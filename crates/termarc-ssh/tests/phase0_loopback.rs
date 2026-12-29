use std::{
    collections::{HashMap, HashSet},
    io,
    net::SocketAddr,
    path::PathBuf,
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    task::{Context as TaskContext, Poll},
    time::Duration,
};

use anyhow::Context;
use rand::rng;
use russh::{
    Channel, ChannelId, ChannelMsg, Disconnect,
    keys::{Algorithm, PrivateKey, PublicKey, PublicKeyOrCertificate},
    server::{self, Auth, Msg, Server as _, Session},
};
use russh_sftp::{
    client::SftpSession,
    protocol::{
        Attrs, Data, ExtendedReply, File, FileAttributes, Handle, Name, Packet, Status, StatusCode,
        Version,
    },
};
use termarc_ssh::{
    Authentication, DynamicSocksOpenRequest, LocalForwardOpenError, LocalForwardOpenRequest,
    McpCommandAction, McpCommandRequest, ProbeResult, ProxyJumpHop, RemoteForwardOpenRequest,
    SftpDirectoryRequest, SftpMutation, SftpMutationError, SftpMutationOutcome,
    SftpMutationRequest, SftpTransferControl, SftpTransferDirection, SftpTransferError,
    SftpTransferOutcome, SftpTransferRequest, TerminalOpenError, TerminalOpenRequest,
    TerminalOutputEvent, execute_mcp_command_action, list_remote_directory_page,
    matches_host_key_pin, mutate_remote_path, open_dynamic_socks, open_local_forward,
    open_remote_forward, open_terminal, ssh_sha256_fingerprint, test_connection, transfer_file,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf, copy_bidirectional},
    net::{TcpListener, TcpStream},
    time::{Instant, sleep_until, timeout},
};

#[path = "support/resume.rs"]
mod resume;

#[derive(Default)]
struct TestServer {
    window_changes: Arc<Mutex<Vec<(u32, u32)>>>,
    authorized_key: Option<PublicKey>,
    disconnect_on_next_data: Arc<AtomicBool>,
    sftp_fail_first_read: Arc<AtomicBool>,
    sftp_pause: Option<Arc<SftpPause>>,
    resume: Option<Arc<Mutex<resume::ResumeFixture>>>,
    command_stdout: Vec<u8>,
    command_stderr: Vec<u8>,
    command_exit_status: u32,
    terminal_start: TestTerminalStart,
    monitor_fixture: bool,
    monitor_execs: Arc<AtomicUsize>,
    connection_count: Arc<AtomicUsize>,
    sftp_response_delay: Option<Duration>,
    sftp_directory_fixture: Option<SftpDirectoryFixture>,
    sftp_readdir_calls: Arc<AtomicUsize>,
}

#[derive(Clone, Copy, Default)]
enum TestTerminalStart {
    #[default]
    Accept,
    RejectPty,
    RejectShell,
    SendBannerBeforeReply,
}

#[derive(Clone, Copy)]
struct SftpDirectoryFixture {
    entry_count: usize,
    entries_per_response: usize,
    eof_delay: Option<Duration>,
}

struct TempFileGuard(PathBuf);

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

impl server::Server for TestServer {
    type Handler = TestSession;

    fn new_client(&mut self, _: Option<SocketAddr>) -> Self::Handler {
        self.connection_count.fetch_add(1, Ordering::SeqCst);
        TestSession {
            window_changes: self.window_changes.clone(),
            authorized_key: self.authorized_key.clone(),
            disconnect_on_next_data: self.disconnect_on_next_data.clone(),
            sftp_fail_first_read: self.sftp_fail_first_read.clone(),
            sftp_pause: self.sftp_pause.clone(),
            resume: self.resume.clone(),
            command_stdout: self.command_stdout.clone(),
            command_stderr: self.command_stderr.clone(),
            command_exit_status: self.command_exit_status,
            terminal_start: self.terminal_start,
            monitor_fixture: self.monitor_fixture,
            monitor_execs: self.monitor_execs.clone(),
            sftp_response_delay: self.sftp_response_delay,
            sftp_directory_fixture: self.sftp_directory_fixture,
            sftp_readdir_calls: self.sftp_readdir_calls.clone(),
            ..Default::default()
        }
    }
}

#[derive(Default)]
struct TestSession {
    channels: HashMap<ChannelId, Channel<Msg>>,
    pty_channels: HashSet<ChannelId>,
    window_changes: Arc<Mutex<Vec<(u32, u32)>>>,
    authorized_key: Option<PublicKey>,
    disconnect_on_next_data: Arc<AtomicBool>,
    sftp_fail_first_read: Arc<AtomicBool>,
    sftp_pause: Option<Arc<SftpPause>>,
    resume: Option<Arc<Mutex<resume::ResumeFixture>>>,
    command_stdout: Vec<u8>,
    command_stderr: Vec<u8>,
    command_exit_status: u32,
    terminal_start: TestTerminalStart,
    monitor_fixture: bool,
    monitor_execs: Arc<AtomicUsize>,
    sftp_response_delay: Option<Duration>,
    sftp_directory_fixture: Option<SftpDirectoryFixture>,
    sftp_readdir_calls: Arc<AtomicUsize>,
    remote_forward_bind_address: Option<String>,
    remote_forward_port: Option<u16>,
    remote_forward_cancel: Option<tokio::sync::watch::Sender<bool>>,
    remote_forward_closed: Option<tokio::sync::oneshot::Receiver<()>>,
}

impl server::Handler for TestSession {
    type Error = russh::Error;

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
        Ok(if user == "phase0" && password == "phase0-test" {
            Auth::Accept
        } else {
            Auth::reject()
        })
    }

    async fn auth_publickey(
        &mut self,
        user: &str,
        key: server::VerifiedPublicKey<'_>,
    ) -> Result<Auth, Self::Error> {
        Ok(
            if user == "phase0" && self.authorized_key.as_ref() == Some(key.public_key) {
                Auth::Accept
            } else {
                Auth::reject()
            },
        )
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

    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<Msg>,
        host_to_connect: &str,
        port_to_connect: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: server::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        let port = u16::try_from(port_to_connect).map_err(|_| russh::Error::Disconnect)?;
        let mut target = TcpStream::connect((host_to_connect, port))
            .await
            .map_err(|_| russh::Error::Disconnect)?;
        reply.accept().await;
        tokio::spawn(async move {
            let mut channel = channel.into_stream();
            let _ = copy_bidirectional(&mut channel, &mut target).await;
        });
        Ok(())
    }

    async fn tcpip_forward(
        &mut self,
        address: &str,
        port: &mut u32,
        session: &mut Session,
    ) -> Result<bool, Self::Error> {
        let Ok(requested_port) = u16::try_from(*port) else {
            return Ok(false);
        };
        let Ok(listener) = TcpListener::bind((address, requested_port)).await else {
            return Ok(false);
        };
        let assigned_port = listener.local_addr()?.port();
        *port = u32::from(assigned_port);
        self.remote_forward_bind_address = Some(address.to_owned());
        self.remote_forward_port = Some(assigned_port);
        let (cancel, mut cancellation) = tokio::sync::watch::channel(false);
        self.remote_forward_cancel = Some(cancel);
        let (closed_sender, closed_receiver) = tokio::sync::oneshot::channel();
        self.remote_forward_closed = Some(closed_receiver);
        let handle = session.handle();
        let connected_address = address.to_owned();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    changed = cancellation.changed() => {
                        if changed.is_err() || *cancellation.borrow_and_update() {
                            break;
                        }
                    }
                    accepted = listener.accept() => {
                        let Ok((mut stream, origin)) = accepted else {
                            break;
                        };
                        let handle = handle.clone();
                        let connected_address = connected_address.clone();
                        tokio::spawn(async move {
                            let Ok(channel) = handle.channel_open_forwarded_tcpip(
                                connected_address,
                                u32::from(assigned_port),
                                origin.ip().to_string(),
                                u32::from(origin.port()),
                            ).await else {
                                return;
                            };
                            let mut remote = channel.into_stream();
                            let _ = copy_bidirectional(&mut stream, &mut remote).await;
                        });
                    }
                }
            }
            let _ = closed_sender.send(());
        });
        Ok(true)
    }

    async fn cancel_tcpip_forward(
        &mut self,
        address: &str,
        port: u32,
        _session: &mut Session,
    ) -> Result<bool, Self::Error> {
        if self.remote_forward_bind_address.as_deref() == Some(address)
            && self.remote_forward_port == u16::try_from(port).ok()
        {
            if let Some(cancel) = self.remote_forward_cancel.take() {
                let _ = cancel.send(true);
            }
            if let Some(closed) = self.remote_forward_closed.take() {
                let _ = timeout(Duration::from_secs(2), closed).await;
            }
            return Ok(true);
        }
        Ok(false)
    }

    async fn pty_request(
        &mut self,
        channel: ChannelId,
        _term: &str,
        _col_width: u32,
        _row_height: u32,
        _pix_width: u32,
        _pix_height: u32,
        _modes: &[(russh::Pty, u32)],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        if matches!(self.terminal_start, TestTerminalStart::RejectPty) {
            return session.channel_failure(channel);
        }
        self.pty_channels.insert(channel);
        // PTY 数据由 Handler::data 处理，不保留未读取的 Channel 队列
        self.channels.remove(&channel);
        session.channel_success(channel)?;
        Ok(())
    }

    async fn shell_request(
        &mut self,
        channel: ChannelId,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        match self.terminal_start {
            TestTerminalStart::RejectShell => return session.channel_failure(channel),
            TestTerminalStart::SendBannerBeforeReply => {
                session.data(channel, b"ready\r\n".to_vec())?;
            }
            _ => {}
        }
        session.channel_success(channel)?;
        Ok(())
    }

    async fn exec_request(
        &mut self,
        channel: ChannelId,
        command: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        let monitor_command = command == b"printf '__TERMARC_ARCH__\\n'; uname -m; printf '__TERMARC_PROCESSES__\\n'; LC_ALL=C ps -eo pid=,pcpu=,rss=,comm= --sort=-pcpu | head -n 5; LC_ALL=C ps -eo pid=,pcpu=,rss=,comm= --sort=-rss | head -n 5";
        if !(self.monitor_fixture && monitor_command)
            && !matches!(
                command,
                b"ps -eo pid,comm,%cpu,%mem --sort=-%cpu | head -n 101"
                    | b"ss -lnt"
                    | b"printf 'phase3-approval-ok'"
            )
        {
            session.channel_failure(channel)?;
            return Ok(());
        }

        session.channel_success(channel)?;
        if monitor_command {
            self.monitor_execs.fetch_add(1, Ordering::SeqCst);
        }
        if !self.command_stdout.is_empty() {
            session.data(channel, self.command_stdout.clone())?;
        }
        if !self.command_stderr.is_empty() {
            session.extended_data(channel, 1, self.command_stderr.clone())?;
        }
        session.exit_status_request(channel, self.command_exit_status)?;
        session.eof(channel)?;
        session.close(channel)?;
        Ok(())
    }

    async fn data(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        if !self.pty_channels.contains(&channel) {
            return Ok(());
        }
        if self.disconnect_on_next_data.swap(false, Ordering::SeqCst) {
            return Err(russh::Error::Disconnect);
        }

        let mut response = b"pty-echo:".to_vec();
        response.extend_from_slice(data);
        session.data(channel, response)?;
        Ok(())
    }

    async fn window_change_request(
        &mut self,
        channel: ChannelId,
        col_width: u32,
        row_height: u32,
        _pix_width: u32,
        _pix_height: u32,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        if self.pty_channels.contains(&channel) {
            self.window_changes
                .lock()
                .expect("window change lock is not poisoned")
                .push((col_width, row_height));
        }
        Ok(())
    }

    async fn subsystem_request(
        &mut self,
        channel: ChannelId,
        name: &str,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        if name != "sftp" {
            session.channel_failure(channel)?;
            return Ok(());
        }

        let Some(channel_stream) = self.channels.remove(&channel) else {
            return Err(russh::Error::Disconnect);
        };
        session.channel_success(channel)?;
        let sftp_stream = channel_stream.into_stream();
        let mut sftp_probe = SftpProbe::with_configuration(
            self.sftp_fail_first_read.clone(),
            self.monitor_fixture,
            self.sftp_directory_fixture,
            self.sftp_readdir_calls.clone(),
        );
        sftp_probe.pause = self.sftp_pause.clone();
        if let Some(shared) = &self.resume {
            sftp_probe.resume_session = shared.lock().unwrap().start_session();
            sftp_probe.resume = Some(shared.clone());
        }
        if let Some(delay) = self.sftp_response_delay.filter(|delay| !delay.is_zero()) {
            russh_sftp::server::run(BatchedResponseDelay::new(sftp_stream, delay), sftp_probe)
                .await;
        } else {
            russh_sftp::server::run(sftp_stream, sftp_probe).await;
        }
        Ok(())
    }
}

struct BatchedResponseDelay<S> {
    reader: tokio::io::ReadHalf<S>,
    responses: tokio::sync::mpsc::UnboundedSender<Vec<u8>>,
}

impl<S> BatchedResponseDelay<S>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    fn new(stream: S, delay: Duration) -> Self {
        let (reader, mut writer) = tokio::io::split(stream);
        let (responses, mut receiver) = tokio::sync::mpsc::unbounded_channel::<Vec<u8>>();
        tokio::spawn(async move {
            while let Some(mut batch) = receiver.recv().await {
                let deadline = tokio::time::sleep(delay);
                tokio::pin!(deadline);
                loop {
                    tokio::select! {
                        Some(response) = receiver.recv() => batch.extend(response),
                        _ = &mut deadline => break,
                    }
                }
                if writer.write_all(&batch).await.is_err() || writer.flush().await.is_err() {
                    break;
                }
            }
        });
        Self { reader, responses }
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for BatchedResponseDelay<S> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().reader).poll_read(cx, buffer)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for BatchedResponseDelay<S> {
    fn poll_write(
        self: Pin<&mut Self>,
        _cx: &mut TaskContext<'_>,
        bytes: &[u8],
    ) -> Poll<io::Result<usize>> {
        let stream = self.get_mut();
        match stream.responses.send(bytes.to_vec()) {
            Ok(()) => Poll::Ready(Ok(bytes.len())),
            Err(_) => Poll::Ready(Err(io::Error::other("response writer has stopped"))),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, _cx: &mut TaskContext<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut TaskContext<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }
}

const MAX_LOOPBACK_SFTP_FILE_BYTES: usize = 64 * 1024 * 1024;

#[derive(Clone, Copy, PartialEq, Eq)]
enum PauseAt {
    Read,
    Close,
}

struct SftpPause {
    at: PauseAt,
    reached: tokio::sync::Notify,
    release: tokio::sync::Notify,
}

struct SftpProbe {
    pause: Option<Arc<SftpPause>>,
    resume: Option<Arc<Mutex<resume::ResumeFixture>>>,
    resume_session: usize,
    root_position: usize,
    root_entry_count: usize,
    root_entries_per_response: usize,
    root_eof_delay: Option<Duration>,
    readdir_calls: Arc<AtomicUsize>,
    files: HashMap<String, Vec<u8>>,
    directories: HashSet<String>,
    fail_first_read: Arc<AtomicBool>,
}

impl Default for SftpProbe {
    fn default() -> Self {
        Self {
            pause: None,
            resume: None,
            resume_session: 0,
            root_position: 0,
            root_entry_count: 2,
            root_entries_per_response: 2,
            root_eof_delay: None,
            readdir_calls: Arc::new(AtomicUsize::new(0)),
            files: HashMap::from([
                ("/authorized/file.txt".to_owned(), b"authorized".to_vec()),
                (
                    "/phase2-retry.txt".to_owned(),
                    b"phase2 retry fixture payload\n".to_vec(),
                ),
                (
                    "/authorized-neighbor/file.txt".to_owned(),
                    b"neighbor".to_vec(),
                ),
                (
                    "/authorized/non-empty/child.txt".to_owned(),
                    b"child".to_vec(),
                ),
            ]),
            directories: HashSet::from([
                "/".to_owned(),
                "/authorized".to_owned(),
                "/authorized/empty".to_owned(),
                "/authorized/non-empty".to_owned(),
                "/authorized-neighbor".to_owned(),
            ]),
            fail_first_read: Arc::new(AtomicBool::new(false)),
        }
    }
}

impl SftpProbe {
    async fn pause_once(&mut self, at: PauseAt) {
        if let Some(pause) = self.pause.take_if(|pause| pause.at == at) {
            pause.reached.notify_one();
            pause.release.notified().await;
        }
    }

    fn with_configuration(
        fail_first_read: Arc<AtomicBool>,
        monitor_fixture: bool,
        directory_fixture: Option<SftpDirectoryFixture>,
        readdir_calls: Arc<AtomicUsize>,
    ) -> Self {
        let mut probe = Self {
            fail_first_read,
            readdir_calls,
            ..Self::default()
        };
        if let Some(fixture) = directory_fixture {
            probe.root_entry_count = fixture.entry_count;
            probe.root_entries_per_response = fixture.entries_per_response.max(1);
            probe.root_eof_delay = fixture.eof_delay;
        }
        if monitor_fixture {
            let mounts = (0..16)
                .map(|index| {
                    let source = if index == 0 {
                        "/dev/root".to_owned()
                    } else {
                        format!("/dev/disk{index}")
                    };
                    let mount_point = if index == 0 {
                        "/".to_owned()
                    } else {
                        format!("/mnt/test{index}")
                    };
                    format!("{source} {mount_point} ext4 rw 0 0\n")
                })
                .collect::<String>();
            probe.files.extend([
                ("/proc/stat".to_owned(), b"cpu 10 0 10 80 0 0 0 0\n".to_vec()),
                ("/proc/meminfo".to_owned(), b"MemTotal: 4096 kB\nMemAvailable: 1024 kB\nSwapTotal: 2048 kB\nSwapFree: 512 kB\n".to_vec()),
                ("/proc/cpuinfo".to_owned(), b"processor : 0\nmodel name : Fixture CPU\n".to_vec()),
                ("/proc/net/dev".to_owned(), b"eth0: 100 0 0 0 0 0 0 0 200 0 0 0 0 0 0 0\n".to_vec()),
                ("/etc/os-release".to_owned(), b"PRETTY_NAME=\"Fixture Linux\"\n".to_vec()),
                ("/proc/mounts".to_owned(), mounts.into_bytes()),
            ]);
        }
        probe
    }

    fn attributes(&self, path: &str) -> Result<FileAttributes, StatusCode> {
        let mut attributes = FileAttributes::default();
        if self.directories.contains(path) {
            attributes.set_dir(true);
            return Ok(attributes);
        }
        let resume = self.resume.as_ref().map(|f| f.lock().unwrap());
        let files = resume.as_ref().map_or(&self.files, |f| &f.files);
        if let Some(contents) = files.get(path) {
            attributes.set_regular(true);
            attributes.size = Some(contents.len() as u64);
            if resume.is_some() {
                attributes.atime = Some(1);
                attributes.mtime = Some(1);
            }
            return Ok(attributes);
        }
        Err(StatusCode::NoSuchFile)
    }
}

impl russh_sftp::server::Handler for SftpProbe {
    type Error = StatusCode;

    fn unimplemented(&self) -> Self::Error {
        StatusCode::OpUnsupported
    }

    async fn init(
        &mut self,
        _version: u32,
        _extensions: HashMap<String, String>,
    ) -> Result<Version, Self::Error> {
        let mut version = Version::new();
        if self.files.contains_key("/proc/mounts") {
            version
                .extensions
                .insert(russh_sftp::extensions::STATVFS.to_owned(), "2".to_owned());
        }
        Ok(version)
    }

    async fn close(&mut self, id: u32, _handle: String) -> Result<Status, Self::Error> {
        self.pause_once(PauseAt::Close).await;
        Ok(Status {
            id,
            status_code: StatusCode::Ok,
            error_message: "Ok".to_owned(),
            language_tag: "en-US".to_owned(),
        })
    }

    async fn open(
        &mut self,
        id: u32,
        filename: String,
        pflags: russh_sftp::protocol::OpenFlags,
        _attrs: FileAttributes,
    ) -> Result<Handle, Self::Error> {
        if let Some(fixture) = &self.resume {
            fixture.lock().unwrap().open(&filename, pflags)?;
            return Ok(Handle {
                id,
                handle: filename,
            });
        }
        let monitor_file = self.files.contains_key(&filename)
            && (filename.starts_with("/proc/") || filename == "/etc/os-release");
        if !monitor_file && !matches!(filename.as_str(), "/roundtrip.txt" | "/phase2-retry.txt") {
            return Err(StatusCode::NoSuchFile);
        }
        self.files.entry(filename.clone()).or_default();
        Ok(Handle {
            id,
            handle: filename,
        })
    }

    async fn read(
        &mut self,
        id: u32,
        handle: String,
        offset: u64,
        len: u32,
    ) -> Result<Data, Self::Error> {
        self.pause_once(PauseAt::Read).await;
        if self.fail_first_read.swap(false, Ordering::AcqRel) {
            return Err(StatusCode::Failure);
        }
        let mut resume = self.resume.as_ref().map(|f| f.lock().unwrap());
        let files = match resume.as_mut() {
            Some(fixture) => fixture.read_at(self.resume_session, offset, len)?,
            None => &self.files,
        };
        let Some(contents) = files.get(&handle) else {
            return Err(StatusCode::NoSuchFile);
        };
        let Ok(start) = usize::try_from(offset) else {
            return Err(StatusCode::Failure);
        };
        if start >= contents.len() {
            return Err(StatusCode::Eof);
        }
        let end = start.saturating_add(len as usize).min(contents.len());
        Ok(Data {
            id,
            data: contents[start..end].to_vec(),
        })
    }

    async fn write(
        &mut self,
        id: u32,
        handle: String,
        offset: u64,
        data: Vec<u8>,
    ) -> Result<Status, Self::Error> {
        let mut resume = self.resume.as_ref().map(|f| f.lock().unwrap());
        let files = match resume.as_mut() {
            Some(fixture) => {
                fixture.sessions[self.resume_session].writes.push(offset);
                &mut fixture.files
            }
            None => &mut self.files,
        };
        let Some(contents) = files.get_mut(&handle) else {
            return Err(StatusCode::NoSuchFile);
        };
        let Ok(start) = usize::try_from(offset) else {
            return Err(StatusCode::Failure);
        };
        let end = start.saturating_add(data.len());
        if end > MAX_LOOPBACK_SFTP_FILE_BYTES {
            return Err(StatusCode::Failure);
        }
        contents.resize(contents.len().max(end), 0);
        contents[start..end].copy_from_slice(&data);
        Ok(Status {
            id,
            status_code: StatusCode::Ok,
            error_message: "Ok".to_owned(),
            language_tag: "en-US".to_owned(),
        })
    }

    async fn opendir(&mut self, id: u32, path: String) -> Result<Handle, Self::Error> {
        Ok(Handle { id, handle: path })
    }

    async fn readdir(&mut self, id: u32, handle: String) -> Result<Name, Self::Error> {
        self.readdir_calls.fetch_add(1, Ordering::SeqCst);
        if handle == "/" && self.root_position < self.root_entry_count {
            let start = self.root_position;
            let end = start
                .saturating_add(self.root_entries_per_response)
                .min(self.root_entry_count);
            self.root_position = end;
            return Ok(Name {
                id,
                files: (start..end)
                    .map(|index| {
                        let name = match index {
                            0 => "phase0.txt".to_owned(),
                            1 => "phase2-retry.txt".to_owned(),
                            _ => format!("fixture-{index:04}.txt"),
                        };
                        // 有实际内容的测试文件需向目录列表和 stat 返回一致的类型与大小
                        let attrs = self.attributes(&format!("/{name}")).unwrap_or_default();
                        File::new(name, attrs)
                    })
                    .collect(),
            });
        }
        if handle == "/"
            && let Some(delay) = self.root_eof_delay
        {
            tokio::time::sleep(delay).await;
        }
        Err(StatusCode::Eof)
    }

    async fn lstat(&mut self, id: u32, path: String) -> Result<Attrs, Self::Error> {
        Ok(Attrs {
            id,
            attrs: self.attributes(&path)?,
        })
    }

    async fn stat(&mut self, id: u32, path: String) -> Result<Attrs, Self::Error> {
        self.lstat(id, path).await
    }

    async fn rename(
        &mut self,
        id: u32,
        oldpath: String,
        newpath: String,
    ) -> Result<Status, Self::Error> {
        let fixture = self.resume.as_ref().ok_or(StatusCode::OpUnsupported)?;
        let mut fixture = fixture.lock().unwrap();
        if fixture.files.contains_key(&newpath) {
            return Err(StatusCode::Failure);
        }
        let data = fixture
            .files
            .remove(&oldpath)
            .ok_or(StatusCode::NoSuchFile)?;
        fixture.files.insert(newpath, data);
        Ok(Status {
            id,
            status_code: StatusCode::Ok,
            error_message: "Ok".to_owned(),
            language_tag: "en-US".to_owned(),
        })
    }

    async fn remove(&mut self, id: u32, filename: String) -> Result<Status, Self::Error> {
        let mut resume = self.resume.as_ref().map(|f| f.lock().unwrap());
        let files = resume.as_mut().map_or(&mut self.files, |f| &mut f.files);
        if files.remove(&filename).is_none() {
            return Err(StatusCode::NoSuchFile);
        }
        Ok(Status {
            id,
            status_code: StatusCode::Ok,
            error_message: "Ok".to_owned(),
            language_tag: "en-US".to_owned(),
        })
    }

    async fn extended(
        &mut self,
        id: u32,
        request: String,
        _data: Vec<u8>,
    ) -> Result<Packet, Self::Error> {
        if request != russh_sftp::extensions::STATVFS {
            return Err(StatusCode::OpUnsupported);
        }
        let mut data = Vec::with_capacity(11 * std::mem::size_of::<u64>());
        for value in [4096_u64, 4096, 100, 25, 25, 1000, 500, 500, 1, 0, 255] {
            data.extend_from_slice(&value.to_be_bytes());
        }
        Ok(Packet::ExtendedReply(ExtendedReply { id, data }))
    }

    async fn rmdir(&mut self, id: u32, path: String) -> Result<Status, Self::Error> {
        if !self.directories.contains(&path) || path == "/" {
            return Err(StatusCode::NoSuchFile);
        }
        let child_prefix = format!("{}/", path.trim_end_matches('/'));
        if self
            .files
            .keys()
            .any(|file| file.starts_with(&child_prefix))
            || self
                .directories
                .iter()
                .any(|directory| directory != &path && directory.starts_with(&child_prefix))
        {
            return Err(StatusCode::Failure);
        }
        self.directories.remove(&path);
        Ok(Status {
            id,
            status_code: StatusCode::Ok,
            error_message: "Ok".to_owned(),
            language_tag: "en-US".to_owned(),
        })
    }

    async fn realpath(&mut self, id: u32, _path: String) -> Result<Name, Self::Error> {
        let path = _path;
        let canonical = path.split('/').fold(Vec::new(), |mut segments, segment| {
            match segment {
                "" | "." => {}
                ".." => {
                    segments.pop();
                }
                value => segments.push(value),
            }
            segments
        });
        let canonical = format!("/{}", canonical.join("/"));
        if self.attributes(&canonical).is_err() {
            return Err(StatusCode::NoSuchFile);
        }
        Ok(Name {
            id,
            files: vec![File::dummy(canonical)],
        })
    }
}

async fn mutate_test_path(
    address: SocketAddr,
    confirmed_pins: HashMap<String, String>,
    path: &str,
    allowed_roots: Vec<String>,
) -> Result<SftpMutationOutcome, SftpMutationError> {
    mutate_remote_path(SftpMutationRequest {
        hostname: "127.0.0.1",
        port: address.port(),
        username: "phase0",
        authentication: Authentication::Password("phase0-test".to_owned()),
        confirmed_pins,
        timeout_duration: Duration::from_secs(3),
        mutation: SftpMutation::DeleteWithinRoots {
            path: path.to_owned(),
            allowed_roots,
        },
    })
    .await
}

struct PinnedHostKey {
    fingerprint: String,
}

impl russh::client::Handler for PinnedHostKey {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        offered: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        Ok(matches_host_key_pin(offered, &self.fingerprint))
    }
}

async fn spawn_loopback_ssh_server() -> anyhow::Result<(
    SocketAddr,
    String,
    tokio::task::JoinHandle<anyhow::Result<()>>,
)> {
    spawn_loopback_ssh_server_with(TestServer::default()).await
}

async fn spawn_loopback_ssh_server_with(
    mut test_server: TestServer,
) -> anyhow::Result<(
    SocketAddr,
    String,
    tokio::task::JoinHandle<anyhow::Result<()>>,
)> {
    let host_key = PrivateKey::random(&mut rng(), Algorithm::Ed25519)?;
    let fingerprint = ssh_sha256_fingerprint(host_key.public_key());
    let config = Arc::new(server::Config {
        keys: vec![host_key],
        inactivity_timeout: Some(Duration::from_secs(10)),
        ..Default::default()
    });
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let task = tokio::spawn(async move {
        test_server
            .run_on_socket(config, &listener)
            .await
            .map_err(anyhow::Error::from)
    });
    Ok((address, fingerprint, task))
}

fn loopback_terminal_request(
    address: SocketAddr,
    fingerprint: String,
) -> TerminalOpenRequest<'static> {
    TerminalOpenRequest {
        hostname: "127.0.0.1",
        port: address.port(),
        username: "phase0",
        authentication: Authentication::Password("phase0-test".to_owned()),
        confirmed_pins: HashMap::from([("ssh-ed25519".to_owned(), fingerprint)]),
        timeout_duration: Duration::from_secs(3),
        columns: 100,
        rows: 32,
    }
}

#[tokio::test]
async fn terminal_start_reports_pty_and_shell_rejection() -> anyhow::Result<()> {
    for (terminal_start, request) in [
        (TestTerminalStart::RejectPty, "PTY"),
        (TestTerminalStart::RejectShell, "Shell"),
    ] {
        let (address, fingerprint, task) = spawn_loopback_ssh_server_with(TestServer {
            terminal_start,
            ..Default::default()
        })
        .await?;
        let result = open_terminal(loopback_terminal_request(address, fingerprint)).await;
        task.abort();
        match result {
            Err(TerminalOpenError::Failed(reason)) => {
                assert_eq!(reason, format!("远程服务器拒绝 {request} 请求"));
            }
            Err(error) => anyhow::bail!("expected {request} rejection, got {error:?}"),
            Ok(_) => anyhow::bail!("terminal reported connected after {request} rejection"),
        }
    }
    Ok(())
}

#[tokio::test]
async fn terminal_start_preserves_output_before_shell_confirmation() -> anyhow::Result<()> {
    let (address, fingerprint, task) = spawn_loopback_ssh_server_with(TestServer {
        terminal_start: TestTerminalStart::SendBannerBeforeReply,
        ..Default::default()
    })
    .await?;
    let result = async {
        let (control, mut output) = open_terminal(loopback_terminal_request(address, fingerprint))
            .await
            .map_err(|error| anyhow::anyhow!("{error:?}"))?;
        let first = timeout(Duration::from_secs(3), output.recv()).await?;
        assert!(matches!(first, Some(TerminalOutputEvent::Data(data)) if data == b"ready\r\n"));
        control.close().await
    }
    .await;
    task.abort();
    result
}

fn loopback_download_request(
    address: SocketAddr,
    fingerprint: &str,
    local_path: &std::path::Path,
) -> SftpTransferRequest<'static> {
    SftpTransferRequest {
        hostname: "127.0.0.1",
        port: address.port(),
        username: "phase0",
        authentication: Authentication::Password("phase0-test".to_owned()),
        confirmed_pins: HashMap::from([("ssh-ed25519".to_owned(), fingerprint.to_owned())]),
        timeout_duration: Duration::from_secs(10),
        direction: SftpTransferDirection::Download,
        local_path: Some(local_path.to_path_buf()),
        source_remote_path: None,
        remote_path: "/phase2-retry.txt".to_owned(),
        overwrite: false,
    }
}

#[tokio::test]
async fn monitor_metrics_keep_sftp_data_when_optional_process_output_is_unavailable()
-> anyhow::Result<()> {
    for (output, expected_process) in [
        (
            b"__TERMARC_ARCH__\nx86_64\n__TERMARC_PROCESSES__\n42 12.5 2048 worker\n".to_vec(),
            true,
        ),
        (vec![b'x'; 16 * 1024 + 1], false),
        (Vec::new(), false),
    ] {
        let monitor_execs = Arc::new(AtomicUsize::new(0));
        let (address, fingerprint, task) = spawn_loopback_ssh_server_with(TestServer {
            monitor_fixture: true,
            monitor_execs: monitor_execs.clone(),
            command_stdout: output,
            ..Default::default()
        })
        .await?;
        let request = |include_processes, pins| termarc_ssh::LinuxMetricsRequest {
            hostname: "127.0.0.1",
            port: address.port(),
            username: "phase0",
            authentication: Authentication::Password("phase0-test".to_owned()),
            confirmed_pins: pins,
            timeout_duration: Duration::from_secs(5),
            include_processes,
        };
        let result = async {
            let unknown = termarc_ssh::read_linux_metrics(request(true, HashMap::new())).await;
            anyhow::ensure!(matches!(
                unknown,
                Err(termarc_ssh::LinuxMetricsError::HostKeyRejected { .. })
            ));
            anyhow::ensure!(monitor_execs.load(Ordering::SeqCst) == 0);
            let pins = HashMap::from([("ssh-ed25519".to_owned(), fingerprint)]);
            let sftp_only = termarc_ssh::read_linux_metrics(request(false, pins.clone()))
                .await
                .map_err(|error| anyhow::anyhow!("SFTP-only metrics failed: {error:?}"))?;
            anyhow::ensure!(sftp_only.processes.is_none() && sftp_only.architecture.is_none());
            anyhow::ensure!(monitor_execs.load(Ordering::SeqCst) == 0);
            let desktop = termarc_ssh::read_linux_metrics(request(true, pins))
                .await
                .map_err(|error| anyhow::anyhow!("desktop metrics failed: {error:?}"))?;
            anyhow::ensure!(desktop.memory_total_bytes == 4096 * 1024);
            anyhow::ensure!(desktop.swap_total_bytes == Some(2048 * 1024));
            anyhow::ensure!(desktop.cpu_model.as_deref() == Some("Fixture CPU"));
            anyhow::ensure!(desktop.network_interfaces.len() == 1);
            anyhow::ensure!(desktop.processes.is_some() == expected_process);
            if expected_process {
                anyhow::ensure!(desktop.architecture.as_deref() == Some("x86_64"));
                anyhow::ensure!(desktop.processes.unwrap()[0].memory_used_bytes == 2048 * 1024);
            }
            anyhow::ensure!(monitor_execs.load(Ordering::SeqCst) == 1);
            Ok::<(), anyhow::Error>(())
        }
        .await;
        task.abort();
        let _ = task.await;
        result?;
    }
    Ok(())
}

#[tokio::test]
async fn monitor_metrics_keep_latency_bounded_when_sftp_responses_are_delayed() -> anyhow::Result<()>
{
    let monitor_execs = Arc::new(AtomicUsize::new(0));
    let (address, fingerprint, task) = spawn_loopback_ssh_server_with(TestServer {
        monitor_fixture: true,
        monitor_execs: monitor_execs.clone(),
        sftp_response_delay: Some(Duration::from_millis(150)),
        ..Default::default()
    })
    .await?;
    let started = Instant::now();
    let result = termarc_ssh::read_linux_metrics(termarc_ssh::LinuxMetricsRequest {
        hostname: "127.0.0.1",
        port: address.port(),
        username: "phase0",
        authentication: Authentication::Password("phase0-test".to_owned()),
        confirmed_pins: HashMap::from([("ssh-ed25519".to_owned(), fingerprint)]),
        timeout_duration: Duration::from_secs(10),
        include_processes: true,
    })
    .await;
    let elapsed = started.elapsed();
    task.abort();
    let _ = task.await;
    let metrics =
        result.map_err(|error| anyhow::anyhow!("collect delayed loopback metrics: {error:?}"))?;
    println!("delayed-metrics elapsed={}ms", elapsed.as_millis());
    anyhow::ensure!(
        elapsed < Duration::from_secs(3),
        "metrics collection took {elapsed:?} with a 150 ms SFTP response delay"
    );
    anyhow::ensure!(metrics.memory_total_bytes == 4096 * 1024);
    anyhow::ensure!(metrics.disks.len() == 16);
    anyhow::ensure!(metrics.disks[0].mount_point == "/");
    anyhow::ensure!(metrics.disks[0].used_bytes == 75 * 4096);
    anyhow::ensure!(monitor_execs.load(Ordering::SeqCst) == 1);
    Ok(())
}

#[tokio::test]
async fn terminal_directory_page_completes_with_delayed_sftp_responses() -> anyhow::Result<()> {
    let (address, fingerprint, task) = spawn_loopback_ssh_server_with(TestServer {
        sftp_response_delay: Some(Duration::from_millis(150)),
        ..Default::default()
    })
    .await?;
    let result = async {
        let (control, _output) = open_terminal(TerminalOpenRequest {
            hostname: "127.0.0.1",
            port: address.port(),
            username: "phase0",
            authentication: Authentication::Password("phase0-test".to_owned()),
            confirmed_pins: HashMap::from([("127.0.0.1".to_owned(), fingerprint)]),
            timeout_duration: Duration::from_secs(5),
            columns: 100,
            rows: 32,
        })
        .await
        .map_err(|error| anyhow::anyhow!("open a pinned terminal session: {error:?}"))?;
        let started = Instant::now();
        let listing = control
            .list_remote_directory_page(".", 0, 500, Duration::from_secs(5))
            .await
            .map_err(|error| anyhow::anyhow!("list the terminal directory page: {error:?}"))?;
        let elapsed = started.elapsed();
        println!("delayed-directory-page elapsed={}ms", elapsed.as_millis());
        anyhow::ensure!(
            elapsed < Duration::from_secs(3),
            "directory page took {elapsed:?} with a 150 ms SFTP response delay"
        );
        anyhow::ensure!(listing.entries.len() == 2);
        anyhow::ensure!(
            listing.entries.iter().any(|entry| {
                entry.name == "phase2-retry.txt"
                    && entry.kind == termarc_ssh::SftpEntryKind::File
                    && entry.size == Some(b"phase2 retry fixture payload\n".len() as u64)
            }),
            "the desktop file list must recognize the retry fixture as a downloadable file"
        );
        control.close().await?;
        Ok::<(), anyhow::Error>(())
    }
    .await;
    task.abort();
    let _ = task.await;
    result
}

#[tokio::test]
async fn terminal_metrics_reuse_the_pinned_ssh_connection() -> anyhow::Result<()> {
    let connection_count = Arc::new(AtomicUsize::new(0));
    let monitor_execs = Arc::new(AtomicUsize::new(0));
    let (address, fingerprint, task) = spawn_loopback_ssh_server_with(TestServer {
        monitor_fixture: true,
        connection_count: connection_count.clone(),
        monitor_execs: monitor_execs.clone(),
        sftp_response_delay: Some(Duration::from_millis(150)),
        ..Default::default()
    })
    .await?;
    let result = async {
        let (control, _output) = open_terminal(TerminalOpenRequest {
            hostname: "127.0.0.1",
            port: address.port(),
            username: "phase0",
            authentication: Authentication::Password("phase0-test".to_owned()),
            confirmed_pins: HashMap::from([("127.0.0.1".to_owned(), fingerprint)]),
            timeout_duration: Duration::from_secs(5),
            columns: 100,
            rows: 32,
        })
        .await
        .map_err(|error| anyhow::anyhow!("open a pinned terminal session: {error:?}"))?;
        anyhow::ensure!(connection_count.load(Ordering::SeqCst) == 1);
        let started = Instant::now();
        let metrics = control
            .read_linux_metrics(Duration::from_secs(5))
            .await
            .context("collect terminal session metrics")?;
        let elapsed = started.elapsed();
        println!("reused-session-metrics elapsed={}ms", elapsed.as_millis());
        anyhow::ensure!(elapsed < Duration::from_secs(3));
        anyhow::ensure!(metrics.memory_total_bytes == 4096 * 1024);
        anyhow::ensure!(metrics.disks.len() == 16);
        anyhow::ensure!(connection_count.load(Ordering::SeqCst) == 1);
        anyhow::ensure!(monitor_execs.load(Ordering::SeqCst) == 1);
        control.close().await?;
        Ok::<(), anyhow::Error>(())
    }
    .await;
    task.abort();
    let _ = task.await;
    result
}

#[tokio::test]
async fn terminal_directory_pages_complete_during_metrics_sampling() -> anyhow::Result<()> {
    let monitor_execs = Arc::new(AtomicUsize::new(0));
    let (address, fingerprint, task) = spawn_loopback_ssh_server_with(TestServer {
        monitor_fixture: true,
        monitor_execs: monitor_execs.clone(),
        sftp_response_delay: Some(Duration::from_millis(150)),
        ..Default::default()
    })
    .await?;
    let result = async {
        let (control, _output) = open_terminal(TerminalOpenRequest {
            hostname: "127.0.0.1",
            port: address.port(),
            username: "phase0",
            authentication: Authentication::Password("phase0-test".to_owned()),
            confirmed_pins: HashMap::from([("127.0.0.1".to_owned(), fingerprint)]),
            timeout_duration: Duration::from_secs(5),
            columns: 100,
            rows: 32,
        })
        .await
        .map_err(|error| anyhow::anyhow!("open a pinned terminal session: {error:?}"))?;

        let started = Instant::now();
        let (metrics, table_page, tree_page) = tokio::join!(
            control.read_linux_metrics(Duration::from_secs(5)),
            control.list_remote_directory_page("/", 0, 100, Duration::from_secs(5)),
            control.list_remote_directory_page("/", 0, 200, Duration::from_secs(5)),
        );
        let elapsed = started.elapsed();
        println!(
            "concurrent-directory-metrics elapsed={}ms",
            elapsed.as_millis()
        );

        let metrics = metrics.context("collect terminal session metrics")?;
        let table_page =
            table_page.map_err(|error| anyhow::anyhow!("list the file table: {error:?}"))?;
        let tree_page =
            tree_page.map_err(|error| anyhow::anyhow!("list the directory tree: {error:?}"))?;
        anyhow::ensure!(elapsed < Duration::from_secs(3));
        anyhow::ensure!(metrics.memory_total_bytes == 4096 * 1024);
        anyhow::ensure!(table_page.entries.len() == 2);
        anyhow::ensure!(tree_page.entries.len() == 2);
        anyhow::ensure!(monitor_execs.load(Ordering::SeqCst) == 1);
        control.close().await?;
        Ok::<(), anyhow::Error>(())
    }
    .await;
    task.abort();
    let _ = task.await;
    result
}

#[tokio::test]
async fn terminal_directory_page_returns_before_slow_end_of_directory_probe() -> anyhow::Result<()>
{
    let (address, fingerprint, task) = spawn_loopback_ssh_server_with(TestServer {
        sftp_response_delay: Some(Duration::from_millis(100)),
        sftp_directory_fixture: Some(SftpDirectoryFixture {
            entry_count: 20,
            entries_per_response: 20,
            eof_delay: Some(Duration::from_millis(1800)),
        }),
        ..Default::default()
    })
    .await?;
    let result = async {
        let (control, _output) = open_terminal(TerminalOpenRequest {
            hostname: "127.0.0.1",
            port: address.port(),
            username: "phase0",
            authentication: Authentication::Password("phase0-test".to_owned()),
            confirmed_pins: HashMap::from([("127.0.0.1".to_owned(), fingerprint)]),
            timeout_duration: Duration::from_secs(5),
            columns: 100,
            rows: 32,
        })
        .await
        .map_err(|error| anyhow::anyhow!("open a pinned terminal session: {error:?}"))?;

        let started = Instant::now();
        let page = control
            .list_remote_directory_page("/", 0, 100, Duration::from_secs(5))
            .await
            .map_err(|error| anyhow::anyhow!("list the first file-table page: {error:?}"))?;
        let elapsed = started.elapsed();
        println!(
            "directory-page-before-eof elapsed={}ms",
            elapsed.as_millis()
        );

        anyhow::ensure!(page.entries.len() == 20);
        anyhow::ensure!(
            elapsed < Duration::from_millis(1600),
            "the first page waited for the delayed EOF probe: {elapsed:?}"
        );
        anyhow::ensure!(
            page.truncated,
            "a page returned before EOF should expose a continuation cursor"
        );

        let next_page = control
            .list_remote_directory_page("/", 20, 100, Duration::from_secs(5))
            .await
            .map_err(|error| anyhow::anyhow!("check the next file-table page: {error:?}"))?;
        anyhow::ensure!(next_page.entries.is_empty());
        anyhow::ensure!(!next_page.truncated);
        control.close().await?;
        Ok::<(), anyhow::Error>(())
    }
    .await;
    task.abort();
    let _ = task.await;
    result
}

#[tokio::test]
async fn terminal_directory_pages_reuse_cursor_without_rescanning_previous_entries()
-> anyhow::Result<()> {
    let readdir_calls = Arc::new(AtomicUsize::new(0));
    let (address, fingerprint, task) = spawn_loopback_ssh_server_with(TestServer {
        sftp_response_delay: Some(Duration::from_millis(5)),
        sftp_directory_fixture: Some(SftpDirectoryFixture {
            entry_count: 40,
            entries_per_response: 20,
            eof_delay: None,
        }),
        sftp_readdir_calls: readdir_calls.clone(),
        ..Default::default()
    })
    .await?;
    let result = async {
        let (control, _output) = open_terminal(TerminalOpenRequest {
            hostname: "127.0.0.1",
            port: address.port(),
            username: "phase0",
            authentication: Authentication::Password("phase0-test".to_owned()),
            confirmed_pins: HashMap::from([("127.0.0.1".to_owned(), fingerprint)]),
            timeout_duration: Duration::from_secs(5),
            columns: 100,
            rows: 32,
        })
        .await
        .map_err(|error| anyhow::anyhow!("open a pinned terminal session: {error:?}"))?;

        let first_page = control
            .list_remote_directory_page("/", 0, 100, Duration::from_secs(5))
            .await
            .map_err(|error| anyhow::anyhow!("list the first directory page: {error:?}"))?;
        anyhow::ensure!(first_page.entries.len() == 20);
        anyhow::ensure!(first_page.truncated);
        anyhow::ensure!(readdir_calls.load(Ordering::SeqCst) == 1);

        let second_page = control
            .list_remote_directory_page(&first_page.canonical_path, 20, 100, Duration::from_secs(5))
            .await
            .map_err(|error| anyhow::anyhow!("list the second directory page: {error:?}"))?;
        anyhow::ensure!(second_page.entries.len() == 20);
        anyhow::ensure!(second_page.truncated);
        anyhow::ensure!(
            readdir_calls.load(Ordering::SeqCst) == 2,
            "the second page reopened SFTP and rescanned the first page"
        );

        let final_page = control
            .list_remote_directory_page(
                &second_page.canonical_path,
                40,
                100,
                Duration::from_secs(5),
            )
            .await
            .map_err(|error| anyhow::anyhow!("check the final directory page: {error:?}"))?;
        anyhow::ensure!(final_page.entries.is_empty());
        anyhow::ensure!(!final_page.truncated);
        anyhow::ensure!(readdir_calls.load(Ordering::SeqCst) == 3);
        control.close().await?;
        Ok::<(), anyhow::Error>(())
    }
    .await;
    task.abort();
    let _ = task.await;
    result
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn terminal_directory_pages_reuse_cursor_for_noncanonical_request_paths() -> anyhow::Result<()>
{
    let readdir_calls = Arc::new(AtomicUsize::new(0));
    let (address, fingerprint, task) = spawn_loopback_ssh_server_with(TestServer {
        sftp_directory_fixture: Some(SftpDirectoryFixture {
            entry_count: 40,
            entries_per_response: 20,
            eof_delay: None,
        }),
        sftp_readdir_calls: readdir_calls.clone(),
        ..Default::default()
    })
    .await?;
    let result = async {
        let (control, _output) = open_terminal(TerminalOpenRequest {
            hostname: "127.0.0.1",
            port: address.port(),
            username: "phase0",
            authentication: Authentication::Password("phase0-test".to_owned()),
            confirmed_pins: HashMap::from([("127.0.0.1".to_owned(), fingerprint)]),
            timeout_duration: Duration::from_secs(5),
            columns: 100,
            rows: 32,
        })
        .await
        .map_err(|error| anyhow::anyhow!("open a pinned terminal session: {error:?}"))?;

        let first_page = control
            .list_remote_directory_page("/./", 0, 100, Duration::from_secs(5))
            .await
            .map_err(|error| anyhow::anyhow!("list the first directory page: {error:?}"))?;
        anyhow::ensure!(first_page.canonical_path == "/");
        anyhow::ensure!(first_page.entries.len() == 20);
        anyhow::ensure!(first_page.truncated);
        anyhow::ensure!(readdir_calls.load(Ordering::SeqCst) == 1);

        let second_page = control
            .list_remote_directory_page("/./", 20, 100, Duration::from_secs(5))
            .await
            .map_err(|error| anyhow::anyhow!("list the second directory page: {error:?}"))?;
        anyhow::ensure!(second_page.entries.len() == 20);
        anyhow::ensure!(second_page.truncated);
        let readdir_calls_after_second_page = readdir_calls.load(Ordering::SeqCst);
        anyhow::ensure!(
            readdir_calls_after_second_page == 2,
            "a path alias should reuse its cursor instead of rescanning the first page; observed {readdir_calls_after_second_page} readdir calls"
        );

        let final_page = control
            .list_remote_directory_page("/./", 40, 100, Duration::from_secs(5))
            .await
            .map_err(|error| anyhow::anyhow!("check the final directory page: {error:?}"))?;
        anyhow::ensure!(final_page.entries.is_empty());
        anyhow::ensure!(!final_page.truncated);
        anyhow::ensure!(readdir_calls.load(Ordering::SeqCst) == 3);
        control.close().await?;
        Ok::<(), anyhow::Error>(())
    }
    .await;
    task.abort();
    let _ = task.await;
    result
}

#[tokio::test]
async fn standalone_directory_page_returns_before_slow_end_of_directory_probe() -> anyhow::Result<()>
{
    let (address, fingerprint, task) = spawn_loopback_ssh_server_with(TestServer {
        sftp_response_delay: Some(Duration::from_millis(100)),
        sftp_directory_fixture: Some(SftpDirectoryFixture {
            entry_count: 20,
            entries_per_response: 20,
            eof_delay: Some(Duration::from_millis(1800)),
        }),
        ..Default::default()
    })
    .await?;
    let started = Instant::now();
    let page = list_remote_directory_page(
        SftpDirectoryRequest {
            hostname: "127.0.0.1",
            port: address.port(),
            username: "phase0",
            authentication: Authentication::Password("phase0-test".to_owned()),
            confirmed_pins: HashMap::from([("127.0.0.1".to_owned(), fingerprint.clone())]),
            timeout_duration: Duration::from_secs(5),
            path: "/",
        },
        0,
        100,
    )
    .await
    .map_err(|error| anyhow::anyhow!("list the standalone file-table page: {error:?}"))?;
    let elapsed = started.elapsed();
    println!(
        "standalone-directory-page-before-eof elapsed={}ms",
        elapsed.as_millis()
    );

    anyhow::ensure!(page.entries.len() == 20);
    anyhow::ensure!(
        elapsed < Duration::from_millis(1600),
        "the standalone page waited for the delayed EOF probe: {elapsed:?}"
    );
    anyhow::ensure!(
        page.truncated,
        "a page returned before EOF should expose a continuation cursor"
    );

    let next_page = list_remote_directory_page(
        SftpDirectoryRequest {
            hostname: "127.0.0.1",
            port: address.port(),
            username: "phase0",
            authentication: Authentication::Password("phase0-test".to_owned()),
            confirmed_pins: HashMap::from([("127.0.0.1".to_owned(), fingerprint)]),
            timeout_duration: Duration::from_secs(5),
            path: "/",
        },
        20,
        100,
    )
    .await
    .map_err(|error| anyhow::anyhow!("check the standalone next page: {error:?}"))?;
    anyhow::ensure!(next_page.entries.is_empty());
    anyhow::ensure!(!next_page.truncated);
    task.abort();
    let _ = task.await;
    Ok(())
}

async fn transfer_loopback_download(
    address: SocketAddr,
    fingerprint: &str,
    local_path: &std::path::Path,
) -> std::result::Result<SftpTransferOutcome, SftpTransferError> {
    let (progress, _progress_receiver) = tokio::sync::mpsc::channel(16);
    transfer_file(
        loopback_download_request(address, fingerprint, local_path),
        SftpTransferControl::new(),
        progress,
    )
    .await
}

async fn open_loopback_sftp(
    address: SocketAddr,
    fingerprint: &str,
) -> anyhow::Result<(russh::client::Handle<PinnedHostKey>, SftpSession)> {
    let mut session = russh::client::connect(
        Arc::new(russh::client::Config::default()),
        address,
        PinnedHostKey {
            fingerprint: fingerprint.to_owned(),
        },
    )
    .await?;
    let auth = session
        .authenticate_password("phase0", "phase0-test")
        .await?;
    anyhow::ensure!(auth.success(), "test password authentication failed");

    let channel = session.channel_open_session().await?;
    channel.request_subsystem(true, "sftp").await?;
    let sftp = SftpSession::new(channel.into_stream()).await?;
    Ok((session, sftp))
}

async fn roundtrip_loopback_sftp_file(
    address: SocketAddr,
    fingerprint: &str,
    contents: &[u8],
) -> anyhow::Result<Vec<u8>> {
    let (session, sftp) = open_loopback_sftp(address, fingerprint).await?;
    sftp.write("/roundtrip.txt", contents).await?;
    let downloaded = sftp.read("/roundtrip.txt").await?;
    session
        .disconnect(Disconnect::ByApplication, "roundtrip complete", "en")
        .await?;
    Ok(downloaded)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "manual isolated LiteShell approval fixture"]
async fn phase3_manual_approval_loopback_fixture() -> anyhow::Result<()> {
    let test_server = TestServer {
        command_stdout: b"phase3 approval fixture output\n".to_vec(),
        command_exit_status: 0,
        ..Default::default()
    };
    let (address, fingerprint, _server_task) = spawn_loopback_ssh_server_with(test_server).await?;

    println!(
        "PHASE3_APPROVAL_FIXTURE host=127.0.0.1 port={} user=phase0 password=phase0-test fingerprint={} shell_command=printf 'phase3-approval-ok' delete_path=/authorized/file.txt",
        address.port(),
        fingerprint
    );

    std::future::pending::<anyhow::Result<()>>().await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "manual isolated LiteShell SFTP retry fixture"]
async fn phase2_manual_sftp_retry_loopback_fixture() -> anyhow::Result<()> {
    let test_server = TestServer {
        sftp_fail_first_read: Arc::new(AtomicBool::new(true)),
        ..Default::default()
    };
    let (address, fingerprint, _server_task) = spawn_loopback_ssh_server_with(test_server).await?;

    println!(
        "PHASE2_SFTP_RETRY_FIXTURE host=127.0.0.1 port={} user=phase0 fingerprint={} download=/phase2-retry.txt first_read=fails retry_read=succeeds",
        address.port(),
        fingerprint
    );

    std::future::pending::<anyhow::Result<()>>().await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loopback_sftp_retry_fixture_fails_once_then_serves_the_file() -> anyhow::Result<()> {
    let test_server = TestServer {
        sftp_fail_first_read: Arc::new(AtomicBool::new(true)),
        ..Default::default()
    };
    let (address, fingerprint, server) = spawn_loopback_ssh_server_with(test_server).await?;

    let local_path = TempFileGuard(std::env::temp_dir().join(format!(
        "termarc-phase2-sftp-retry-{}-{}.txt",
        std::process::id(),
        address.port()
    )));
    let first_transfer = transfer_loopback_download(address, &fingerprint, &local_path.0).await;
    anyhow::ensure!(
        first_transfer.is_err(),
        "the first SFTP download should fail"
    );
    anyhow::ensure!(
        !local_path.0.exists(),
        "a failed SFTP download must not create the destination"
    );

    let retry_transfer = transfer_loopback_download(address, &fingerprint, &local_path.0).await;
    anyhow::ensure!(
        matches!(retry_transfer, Ok(SftpTransferOutcome::Completed)),
        "the retry should complete the SFTP download"
    );
    let retry_read = std::fs::read(&local_path.0)?;
    anyhow::ensure!(
        retry_read == b"phase2 retry fixture payload\n",
        "the retry should save the complete fixture file"
    );

    server.abort();
    let _ = server.await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_download_while_waiting_for_remote_read() -> anyhow::Result<()> {
    cancel_paused_download(PauseAt::Read).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_download_while_waiting_for_remote_close() -> anyhow::Result<()> {
    cancel_paused_download(PauseAt::Close).await
}

async fn cancel_paused_download(at: PauseAt) -> anyhow::Result<()> {
    let pause = Arc::new(SftpPause {
        at,
        reached: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
    });
    let (address, fingerprint, server) = spawn_loopback_ssh_server_with(TestServer {
        sftp_pause: Some(pause.clone()),
        ..Default::default()
    })
    .await?;
    let directory = std::env::temp_dir().join(format!(
        "termarc-cancel-{}-{}",
        std::process::id(),
        address.port()
    ));
    std::fs::create_dir(&directory)?;
    let target = directory.join("existing.txt");
    std::fs::write(&target, b"original")?;
    let mut request = loopback_download_request(address, &fingerprint, &target);
    request.overwrite = true;
    let (progress, _receiver) = tokio::sync::mpsc::channel(16);
    let control = SftpTransferControl::new();
    let mut transfer = tokio::spawn(transfer_file(request, control.clone(), progress));
    timeout(Duration::from_secs(5), pause.reached.notified()).await?;
    anyhow::ensure!(control.cancel());
    // 必须在服务端恢复前取消，超时后也要释放测试服务以便清理
    let result = timeout(Duration::from_secs(2), &mut transfer).await;
    pause.release.notify_one();
    if result.is_err() {
        let _ = transfer.await;
    }
    server.abort();
    let _ = server.await;
    anyhow::ensure!(std::fs::read(&target)? == b"original");
    std::fs::remove_file(&target)?;
    std::fs::remove_dir(&directory).context("cancelled download left a temporary file")?;
    anyhow::ensure!(matches!(
        result.context("cancellation waited for the stalled SFTP server")??,
        Ok(SftpTransferOutcome::Cancelled)
    ));
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loopback_sftp_roundtrips_a_64_mib_file() -> anyhow::Result<()> {
    let (address, fingerprint, server) = spawn_loopback_ssh_server().await?;
    let upload = (0..MAX_LOOPBACK_SFTP_FILE_BYTES)
        .map(|offset| (offset % 251) as u8)
        .collect::<Vec<_>>();

    let download = roundtrip_loopback_sftp_file(address, &fingerprint, &upload).await?;
    anyhow::ensure!(
        download == upload,
        "64 MiB SFTP roundtrip changed file contents"
    );

    server.abort();
    let _ = server.await;
    Ok(())
}

async fn run_loopback_terminal_monitor_soak(duration: Duration) -> anyhow::Result<()> {
    const TERMINAL_COUNT: usize = 20;
    const MONITOR_COUNT: usize = 10;
    const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(5);
    const HEARTBEAT_RESPONSE_TIMEOUT: Duration = Duration::from_secs(10);
    const MONITOR_INTERVAL: Duration = Duration::from_secs(60);
    const PROGRESS_INTERVAL: Duration = Duration::from_secs(300);

    let monitor_execs = Arc::new(AtomicUsize::new(0));
    let (address, fingerprint, server) = spawn_loopback_ssh_server_with(TestServer {
        monitor_fixture: true,
        monitor_execs: monitor_execs.clone(),
        command_stdout: b"__TERMARC_ARCH__\nx86_64\n__TERMARC_PROCESSES__\n42 12.5 2048 worker\n"
            .to_vec(),
        ..Default::default()
    })
    .await?;

    let result = async {
        let setup_started = Instant::now();
        let mut terminals = Vec::with_capacity(TERMINAL_COUNT);
        for _ in 0..TERMINAL_COUNT {
            let (control, output) = open_terminal(TerminalOpenRequest {
                hostname: "127.0.0.1",
                port: address.port(),
                username: "phase0",
                authentication: Authentication::Password("phase0-test".to_owned()),
                confirmed_pins: HashMap::from([(
                    "ssh-ed25519".to_owned(),
                    fingerprint.clone(),
                )]),
                timeout_duration: Duration::from_secs(10),
                columns: 120,
                rows: 40,
            })
            .await
            .map_err(|error| anyhow::anyhow!("打开回环终端失败：{error:?}"))?;
            terminals.push((control, output));
        }

        let started = Instant::now();
        let setup_elapsed_ms = started.duration_since(setup_started).as_millis();
        let deadline = started + duration;
        let mut next_heartbeat = started;
        let mut next_monitor_sample = started;
        let mut next_progress = started + PROGRESS_INTERVAL;
        let mut heartbeat_rounds = 0_usize;
        let mut monitor_rounds = 0_usize;

        while Instant::now() < deadline {
            if Instant::now() >= next_heartbeat {
                let active_terminals = std::mem::take(&mut terminals);
                let mut heartbeat_tasks = tokio::task::JoinSet::new();
                for (index, (control, mut output)) in active_terminals.into_iter().enumerate() {
                    let round = heartbeat_rounds;
                    heartbeat_tasks.spawn(async move {
                        let input = format!("soak-{round}-{index}\r").into_bytes();
                        let mut expected = b"pty-echo:".to_vec();
                        expected.extend_from_slice(&input);
                        if let Err(error) = control.write(input).await {
                            let output_status = timeout(Duration::ZERO, output.recv()).await;
                            return Err(error).with_context(|| {
                                format!(
                                    "发送第 {round} 轮终端 {index} 心跳失败（初始化用时 {setup_elapsed_ms} ms，终端输出状态 {output_status:?}）"
                                )
                            });
                        }
                        let event = timeout(HEARTBEAT_RESPONSE_TIMEOUT, output.recv())
                            .await
                            .with_context(|| format!("等待第 {round} 轮终端 {index} 回环响应超时"))?;
                        match event {
                            Some(TerminalOutputEvent::Data(data)) => {
                                anyhow::ensure!(
                                    data == expected,
                                    "第 {round} 轮终端 {index} 回环响应内容不匹配"
                                );
                            }
                            Some(TerminalOutputEvent::Closed { reason, retryable }) => {
                                anyhow::bail!(
                                    "终端 {index} 提前关闭：reason={reason:?}, retryable={retryable}"
                                );
                            }
                            None => anyhow::bail!("终端 {index} 输出通道提前关闭"),
                        }
                        Ok::<_, anyhow::Error>((index, control, output))
                    });
                }

                let mut responsive_terminals = Vec::with_capacity(TERMINAL_COUNT);
                while let Some(result) = heartbeat_tasks.join_next().await {
                    responsive_terminals.push(result.context("终端心跳任务异常退出")??);
                }
                responsive_terminals.sort_by_key(|(index, _, _)| *index);
                terminals = responsive_terminals
                    .into_iter()
                    .map(|(_, control, output)| (control, output))
                    .collect();
                heartbeat_rounds += 1;
                next_heartbeat = Instant::now() + HEARTBEAT_INTERVAL;
            }

            if Instant::now() >= next_monitor_sample {
                let mut monitor_tasks = tokio::task::JoinSet::new();
                for _ in 0..MONITOR_COUNT {
                    let port = address.port();
                    let pin = fingerprint.clone();
                    monitor_tasks.spawn(async move {
                        termarc_ssh::read_linux_metrics(termarc_ssh::LinuxMetricsRequest {
                            hostname: "127.0.0.1",
                            port,
                            username: "phase0",
                            authentication: Authentication::Password("phase0-test".to_owned()),
                            confirmed_pins: HashMap::from([("ssh-ed25519".to_owned(), pin)]),
                            timeout_duration: Duration::from_secs(10),
                            include_processes: true,
                        })
                        .await
                        .map_err(|error| anyhow::anyhow!("回环监控采样失败：{error:?}"))
                    });
                }

                while let Some(result) = monitor_tasks.join_next().await {
                    let snapshot = result.context("回环监控任务异常退出")??;
                    anyhow::ensure!(
                        snapshot.memory_total_bytes == 4096 * 1024,
                        "回环监控返回了错误的内存总量"
                    );
                    anyhow::ensure!(
                        snapshot.processes.as_ref().is_some_and(|rows| rows.len() == 1),
                        "回环监控没有返回预期的进程样本"
                    );
                }
                monitor_rounds += 1;
                next_monitor_sample = Instant::now() + MONITOR_INTERVAL;
            }

            let now = Instant::now();
            if now >= next_progress {
                println!(
                    "loopback soak progress: elapsed={}s terminals={} heartbeats={} monitor_samples={}",
                    now.duration_since(started).as_secs(),
                    TERMINAL_COUNT,
                    heartbeat_rounds * TERMINAL_COUNT,
                    monitor_rounds * MONITOR_COUNT
                );
                next_progress = now + PROGRESS_INTERVAL;
            }

            let wake_at = [deadline, next_heartbeat, next_monitor_sample, next_progress]
                .into_iter()
                .min()
                .expect("wake deadlines are not empty");
            sleep_until(wake_at).await;
        }

        for (control, _) in &terminals {
            control.close().await?;
        }
        for (index, (_, output)) in terminals.iter_mut().enumerate() {
            let event = timeout(Duration::from_secs(5), output.recv())
                .await
                .with_context(|| format!("关闭第 {} 个回环终端超时", index + 1))?;
            anyhow::ensure!(
                matches!(event, Some(TerminalOutputEvent::Closed { .. })),
                "回环终端关闭时没有收到结束事件"
            );
        }
        anyhow::ensure!(
            monitor_execs.load(Ordering::SeqCst) == monitor_rounds * MONITOR_COUNT,
            "回环监控命令数量与成功采样轮数不一致"
        );
        println!(
            "loopback soak complete: setup={setup_elapsed_ms}ms elapsed={}s terminals={} heartbeats={} monitor_samples={}",
            Instant::now().duration_since(started).as_secs(),
            TERMINAL_COUNT,
            heartbeat_rounds * TERMINAL_COUNT,
            monitor_rounds * MONITOR_COUNT
        );
        Ok::<(), anyhow::Error>(())
    }
    .await;

    server.abort();
    let _ = server.await;
    result
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn loopback_keeps_twenty_terminals_and_ten_monitor_sessions_responsive() -> anyhow::Result<()>
{
    run_loopback_terminal_monitor_soak(Duration::from_secs(10)).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn loopback_direct_russh_channel_survives_more_than_one_hundred_pty_echoes()
-> anyhow::Result<()> {
    let (address, fingerprint, server) = spawn_loopback_ssh_server().await?;

    let result = async {
        let mut session = russh::client::connect(
            Arc::new(russh::client::Config::default()),
            address,
            PinnedHostKey { fingerprint },
        )
        .await?;
        let authentication = session
            .authenticate_password("phase0", "phase0-test")
            .await?;
        anyhow::ensure!(authentication.success(), "回环 SSH 认证失败");

        let mut channel = session.channel_open_session().await?;
        channel
            .request_pty(true, "xterm-256color", 120, 40, 0, 0, &[])
            .await?;
        channel.request_shell(true).await?;

        for round in 0..120 {
            let input = format!("direct-{round}").into_bytes();
            let mut expected = b"pty-echo:".to_vec();
            expected.extend_from_slice(&input);
            channel.data_bytes(input).await?;
            let data = timeout(Duration::from_secs(2), async {
                loop {
                    match channel.wait().await {
                        Some(ChannelMsg::Data { data }) => break Some(data),
                        Some(_) => {}
                        None => break None,
                    }
                }
            })
            .await
            .with_context(|| format!("直接 SSH 通道第 {round} 轮回环响应超时"))?
            .with_context(|| format!("直接 SSH 通道第 {round} 轮输出通道提前关闭"))?;
            anyhow::ensure!(data == expected, "直接 SSH 通道第 {round} 轮响应不匹配");
        }

        channel.close().await?;
        session
            .disconnect(
                Disconnect::ByApplication,
                "loopback echo test complete",
                "en",
            )
            .await?;
        Ok::<(), anyhow::Error>(())
    }
    .await;

    server.abort();
    let _ = server.await;
    result
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "10-minute loopback soak for 20 terminals and 10 monitor sessions"]
async fn loopback_twenty_terminal_ten_monitor_10_minute_soak() -> anyhow::Result<()> {
    run_loopback_terminal_monitor_soak(Duration::from_secs(10 * 60)).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "24-hour loopback soak for 20 terminals and 10 monitor sessions"]
async fn loopback_twenty_terminal_ten_monitor_24_hour_soak() -> anyhow::Result<()> {
    run_loopback_terminal_monitor_soak(Duration::from_secs(24 * 60 * 60)).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn proxy_jump_routes_target_ssh_through_two_pinned_and_authenticated_hops()
-> anyhow::Result<()> {
    let (first_address, first_fingerprint, first_server) = spawn_loopback_ssh_server().await?;
    let (second_address, second_fingerprint, second_server) = spawn_loopback_ssh_server().await?;
    let (target_address, target_fingerprint, target_server) = spawn_loopback_ssh_server().await?;

    let make_routed_authentication = |second_pin: &str| Authentication::Routed {
        authentication: Box::new(Authentication::Password("phase0-test".to_owned())),
        proxy_jumps: vec![
            ProxyJumpHop {
                name: "jump-one".to_owned(),
                hostname: "127.0.0.1".to_owned(),
                port: first_address.port(),
                username: "phase0".to_owned(),
                authentication: Authentication::Password("phase0-test".to_owned()),
                confirmed_pins: HashMap::from([(
                    "ssh-ed25519".to_owned(),
                    first_fingerprint.clone(),
                )]),
            },
            ProxyJumpHop {
                name: "jump-two".to_owned(),
                hostname: "127.0.0.1".to_owned(),
                port: second_address.port(),
                username: "phase0".to_owned(),
                authentication: Authentication::Password("phase0-test".to_owned()),
                confirmed_pins: HashMap::from([("ssh-ed25519".to_owned(), second_pin.to_owned())]),
            },
        ],
    };
    let target_pin = HashMap::from([("ssh-ed25519".to_owned(), target_fingerprint.clone())]);

    let routed_probe = test_connection(
        "127.0.0.1",
        target_address.port(),
        "phase0",
        make_routed_authentication(&second_fingerprint),
        target_pin.clone(),
        Duration::from_secs(10),
    )
    .await;

    let result: anyhow::Result<()> = async {
        match routed_probe {
            Ok(ProbeResult::Authenticated) => {
                let bad_jump_pin = test_connection(
                    "127.0.0.1",
                    target_address.port(),
                    "phase0",
                    make_routed_authentication("SHA256:wrong-jump-pin"),
                    target_pin.clone(),
                    Duration::from_secs(10),
                )
                .await;
                let error = bad_jump_pin
                    .err()
                    .context("a changed jump-host key must reject the route")?;
                anyhow::ensure!(
                    error.to_string().contains("jump-two"),
                    "the rejected jump-host error should identify the affected hop: {error:#}"
                );

                let wrong_target_pin = test_connection(
                    "127.0.0.1",
                    target_address.port(),
                    "phase0",
                    make_routed_authentication(&second_fingerprint),
                    HashMap::from([(
                        "ssh-ed25519".to_owned(),
                        "SHA256:wrong-target-pin".to_owned(),
                    )]),
                    Duration::from_secs(10),
                )
                .await?;
                anyhow::ensure!(
                    matches!(
                        wrong_target_pin,
                        ProbeResult::HostKeyRejected {
                            expected_fingerprint: Some(ref expected),
                            ..
                        } if expected == "SHA256:wrong-target-pin"
                    ),
                    "the target key must be checked independently after both jump hops"
                );
                Ok(())
            }
            other => Err(anyhow::anyhow!(
                "a pinned two-hop route did not authenticate: {other:?}"
            )),
        }
    }
    .await;

    first_server.abort();
    second_server.abort();
    target_server.abort();
    let _ = first_server.await;
    let _ = second_server.await;
    let _ = target_server.await;
    result
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn russh_pty_sftp_and_termarc_disconnect_work_over_a_pinned_loopback_connection()
-> anyhow::Result<()> {
    let host_key = PrivateKey::random(&mut rng(), Algorithm::Ed25519)?;
    let host_public_key: PublicKey = host_key.public_key().clone();
    let fingerprint = ssh_sha256_fingerprint(&host_public_key);
    let config = Arc::new(server::Config {
        keys: vec![host_key],
        inactivity_timeout: Some(Duration::from_secs(10)),
        ..Default::default()
    });

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let user_key = PrivateKey::random(&mut rng(), Algorithm::Ed25519)?;
    let user_key_contents = user_key
        .to_openssh(russh::keys::ssh_key::LineEnding::LF)?
        .to_string();
    let mut server = TestServer {
        authorized_key: Some(user_key.public_key().clone()),
        command_stdout: b"fixture diagnostic output\n".to_vec(),
        command_stderr: b"fixture diagnostic warning\n".to_vec(),
        command_exit_status: 23,
        ..Default::default()
    };
    let window_changes = server.window_changes.clone();
    let disconnect_on_next_data = server.disconnect_on_next_data.clone();
    let server_future = server.run_on_socket(config, &listener);
    tokio::pin!(server_future);

    let client_work = async {
        let untrusted_key = PrivateKey::random(&mut rng(), Algorithm::Ed25519)?;
        let rejected = russh::client::connect(
            Arc::new(russh::client::Config::default()),
            address,
            PinnedHostKey {
                fingerprint: ssh_sha256_fingerprint(untrusted_key.public_key()),
            },
        )
        .await;
        anyhow::ensure!(rejected.is_err(), "an unpinned host key must be rejected");

        let mut session = russh::client::connect(
            Arc::new(russh::client::Config::default()),
            address,
            PinnedHostKey {
                fingerprint: fingerprint.clone(),
            },
        )
        .await
        .context("connect with the confirmed host key")?;
        let auth = session
            .authenticate_password("phase0", "phase0-test")
            .await
            .context("authenticate the loopback SSH user")?;
        anyhow::ensure!(auth.success(), "test password authentication failed");

        let mut pty = session
            .channel_open_session()
            .await
            .context("open the loopback PTY channel")?;
        pty.request_pty(true, "xterm-256color", 100, 32, 0, 0, &[])
            .await
            .context("request the loopback PTY")?;
        pty.request_shell(true)
            .await
            .context("request the loopback shell")?;
        pty.window_change(120, 40, 0, 0)
            .await
            .context("resize the loopback PTY")?;

        for input in [b"hello\r".as_slice(), b"second line\r".as_slice()] {
            pty.data(input)
                .await
                .context("send data to the loopback PTY")?;
            let pty_output = timeout(Duration::from_secs(3), async {
                loop {
                    if let Some(ChannelMsg::Data { data }) = pty.wait().await {
                        break data.to_vec();
                    }
                }
            })
            .await
            .context("wait for PTY echo")?;
            let mut expected_output = b"pty-echo:".to_vec();
            expected_output.extend_from_slice(input);
            anyhow::ensure!(
                pty_output == expected_output,
                "PTY echo did not match: {pty_output:?}"
            );
        }

        let sftp_channel = session
            .channel_open_session()
            .await
            .context("open the loopback SFTP channel")?;
        sftp_channel
            .request_subsystem(true, "sftp")
            .await
            .context("request the SFTP subsystem")?;
        let sftp = SftpSession::new(sftp_channel.into_stream())
            .await
            .context("initialize the SFTP client")?;
        let mut entries = sftp
            .read_dir("/")
            .await
            .context("list the loopback SFTP directory")?;
        anyhow::ensure!(
            entries.any(|entry| entry.file_name() == "phase0.txt"),
            "SFTP directory listing did not return the probe file"
        );
        let upload = b"LiteShell SFTP phase 0 roundtrip";
        sftp.write("/roundtrip.txt", upload)
            .await
            .context("write the loopback SFTP file")?;
        let download = sftp
            .read("/roundtrip.txt")
            .await
            .context("read the loopback SFTP file")?;
        anyhow::ensure!(download == upload, "SFTP upload/download bytes changed");
        session
            .disconnect(Disconnect::ByApplication, "probe complete", "en")
            .await?;

        let unconfirmed_probe = test_connection(
            "127.0.0.1",
            address.port(),
            "phase0",
            Authentication::Password("phase0-test".to_owned()),
            HashMap::new(),
            Duration::from_secs(3),
        )
        .await?;
        let observation = match unconfirmed_probe {
            ProbeResult::HostKeyRejected {
                observed,
                expected_fingerprint: None,
            } => observed,
            _ => anyhow::bail!("an unknown host key must be rejected before authentication"),
        };
        anyhow::ensure!(
            observation.fingerprint_sha256 == fingerprint,
            "the connection probe returned the wrong host key fingerprint"
        );
        let previously_confirmed_fingerprint = "SHA256:previously-confirmed".to_owned();
        let algorithm_change_probe = test_connection(
            "127.0.0.1",
            address.port(),
            "phase0",
            Authentication::Password("phase0-test".to_owned()),
            HashMap::from([(
                "previous-algorithm".to_owned(),
                previously_confirmed_fingerprint.clone(),
            )]),
            Duration::from_secs(3),
        )
        .await?;
        match algorithm_change_probe {
            ProbeResult::HostKeyRejected {
                expected_fingerprint: Some(expected),
                ..
            } => anyhow::ensure!(
                expected == previously_confirmed_fingerprint,
                "an unrecognized key algorithm must be compared with a previously confirmed host key"
            ),
            _ => anyhow::bail!("a host key using a new algorithm must still report the known pin"),
        }
        let confirmed_pins = HashMap::from([(
            observation.algorithm.clone(),
            observation.fingerprint_sha256.clone(),
        )]);

        let deleted_file = mutate_test_path(
            address,
            confirmed_pins.clone(),
            "/authorized/file.txt",
            vec!["/authorized".to_owned()],
        )
        .await
        .map_err(|error| anyhow::anyhow!("delete authorized loopback file: {error:?}"))?;
        anyhow::ensure!(
            deleted_file == SftpMutationOutcome::Completed,
            "the authorized remote file was not deleted"
        );
        let deleted_empty_directory = mutate_test_path(
            address,
            confirmed_pins.clone(),
            "/authorized/empty",
            vec!["/authorized".to_owned()],
        )
        .await
        .map_err(|error| anyhow::anyhow!("delete authorized empty directory: {error:?}"))?;
        anyhow::ensure!(
            deleted_empty_directory == SftpMutationOutcome::Completed,
            "the authorized empty directory was not deleted"
        );
        let grant_root_delete = mutate_test_path(
            address,
            confirmed_pins.clone(),
            "/authorized",
            vec!["/authorized".to_owned()],
        )
        .await
        .map_err(|error| anyhow::anyhow!("check grant-root deletion: {error:?}"))?;
        anyhow::ensure!(
            grant_root_delete == SftpMutationOutcome::PathNotAllowed,
            "the configured grant root must not be deletable"
        );
        let neighboring_path_delete = mutate_test_path(
            address,
            confirmed_pins.clone(),
            "/authorized-neighbor/file.txt",
            vec!["/authorized".to_owned()],
        )
        .await
        .map_err(|error| anyhow::anyhow!("check neighboring path boundary: {error:?}"))?;
        anyhow::ensure!(
            neighboring_path_delete == SftpMutationOutcome::PathNotAllowed,
            "a neighboring directory must not pass the grant path boundary"
        );
        let nonempty_directory_delete = mutate_test_path(
            address,
            confirmed_pins.clone(),
            "/authorized/non-empty",
            vec!["/authorized".to_owned()],
        )
        .await;
        anyhow::ensure!(
            matches!(nonempty_directory_delete, Err(SftpMutationError::Failed(_))),
            "a non-empty directory must not be recursively deleted"
        );

        let command_output = execute_mcp_command_action(McpCommandRequest {
            hostname: "127.0.0.1",
            port: address.port(),
            username: "phase0",
            authentication: Authentication::Password("phase0-test".to_owned()),
            confirmed_pins: confirmed_pins.clone(),
            timeout_duration: Duration::from_secs(3),
            action: McpCommandAction::ListProcesses,
        })
        .await
        .map_err(|error| anyhow::anyhow!("MCP SSH command failed: {error:?}"))?;
        anyhow::ensure!(
            command_output.exit_status == Some(23),
            "the MCP SSH action did not preserve the remote non-zero exit status"
        );
        anyhow::ensure!(
            command_output.stdout == "fixture diagnostic output\n"
                && command_output.stderr == "fixture diagnostic warning\n",
            "the MCP SSH action did not preserve both output streams"
        );

        let authenticated_probe = test_connection(
            "127.0.0.1",
            address.port(),
            "phase0",
            Authentication::Password("phase0-test".to_owned()),
            confirmed_pins.clone(),
            Duration::from_secs(3),
        )
        .await?;
        anyhow::ensure!(
            matches!(authenticated_probe, ProbeResult::Authenticated),
            "a confirmed host key and valid password must authenticate"
        );

        let key_authentication = Authentication::PrivateKey {
            contents: user_key_contents.clone(),
            passphrase: None,
        };
        let private_key_probe = test_connection(
            "127.0.0.1",
            address.port(),
            "phase0",
            key_authentication,
            confirmed_pins.clone(),
            Duration::from_secs(3),
        )
        .await?;
        anyhow::ensure!(
            matches!(private_key_probe, ProbeResult::Authenticated),
            "the confirmed host key and authorized private key must authenticate"
        );

        let rejected_probe = test_connection(
            "127.0.0.1",
            address.port(),
            "phase0",
            Authentication::Password("wrong-password".to_owned()),
            confirmed_pins.clone(),
            Duration::from_secs(3),
        )
        .await?;
        anyhow::ensure!(
            matches!(rejected_probe, ProbeResult::AuthenticationRejected),
            "an incorrect password must be reported as an authentication rejection"
        );

        let changed_fingerprint = format!("{}-changed", observation.fingerprint_sha256);
        let changed_pin =
            HashMap::from([(observation.algorithm.clone(), changed_fingerprint.clone())]);
        let changed_key = open_terminal(TerminalOpenRequest {
            hostname: "127.0.0.1",
            port: address.port(),
            username: "phase0",
            authentication: Authentication::Password("phase0-test".to_owned()),
            confirmed_pins: changed_pin,
            timeout_duration: Duration::from_secs(3),
            columns: 100,
            rows: 32,
        })
        .await;
        match changed_key {
            Err(TerminalOpenError::HostKeyRejected {
                observed: actual,
                expected_fingerprint: Some(expected),
            }) => {
                anyhow::ensure!(
                    actual.fingerprint_sha256 == observation.fingerprint_sha256
                        && expected == changed_fingerprint,
                    "a changed host key must report both the observed and stored fingerprints"
                );
            }
            _ => anyhow::bail!("a changed host key must prevent the PTY from opening"),
        }

        let (control, mut output) = open_terminal(TerminalOpenRequest {
            hostname: "127.0.0.1",
            port: address.port(),
            username: "phase0",
            authentication: Authentication::PrivateKey {
                contents: user_key_contents.clone(),
                passphrase: None,
            },
            confirmed_pins: confirmed_pins.clone(),
            timeout_duration: Duration::from_secs(3),
            columns: 100,
            rows: 32,
        })
        .await
        .map_err(|error| anyhow::anyhow!("open a confirmed LiteShell PTY: {error:?}"))?;
        control.resize(120, 40).await?;
        control.write(b"termarc-pty\r".to_vec()).await?;
        let output_event = timeout(Duration::from_secs(3), output.recv())
            .await
            .context("wait for LiteShell PTY output")?
            .context("LiteShell PTY output closed before returning data")?;
        let output_data = match output_event {
            TerminalOutputEvent::Data(data) => data,
            TerminalOutputEvent::Closed { .. } => {
                anyhow::bail!("LiteShell PTY closed before echoing the input")
            }
        };
        anyhow::ensure!(
            output_data == b"pty-echo:termarc-pty\r",
            "LiteShell PTY did not return the echoed input"
        );
        control.close().await?;
        let close_event = timeout(Duration::from_secs(3), output.recv())
            .await
            .context("wait for LiteShell PTY close event")?
            .context("LiteShell PTY output ended without a close event")?;
        match close_event {
            TerminalOutputEvent::Closed { retryable, .. } => anyhow::ensure!(
                !retryable,
                "a user-requested PTY close must not be marked retryable"
            ),
            TerminalOutputEvent::Data(_) => {
                anyhow::bail!("LiteShell PTY returned unexpected data after close")
            }
        }

        disconnect_on_next_data.store(true, Ordering::SeqCst);
        let (control, mut output) = open_terminal(TerminalOpenRequest {
            hostname: "127.0.0.1",
            port: address.port(),
            username: "phase0",
            authentication: Authentication::PrivateKey {
                contents: user_key_contents,
                passphrase: None,
            },
            confirmed_pins,
            timeout_duration: Duration::from_secs(3),
            columns: 100,
            rows: 32,
        })
        .await
        .map_err(|error| anyhow::anyhow!("open a second LiteShell PTY: {error:?}"))?;
        control.write(b"disconnect-now\r".to_vec()).await?;
        let disconnect_event = timeout(Duration::from_secs(3), output.recv())
            .await
            .context("wait for unexpected LiteShell PTY disconnect")?
            .context("LiteShell PTY output closed without a disconnect event")?;
        match disconnect_event {
            TerminalOutputEvent::Closed { reason, retryable } => {
                anyhow::ensure!(
                    retryable,
                    "an unexpected SSH transport loss must be retryable"
                );
                anyhow::ensure!(
                    reason.as_deref() == Some("SSH 连接意外关闭"),
                    "unexpected SSH transport loss should report its reason"
                );
            }
            TerminalOutputEvent::Data(_) => {
                anyhow::bail!("LiteShell PTY returned data instead of a disconnect event")
            }
        }
        Ok::<(), anyhow::Error>(())
    };

    tokio::select! {
        server_result = &mut server_future => {
            anyhow::bail!("loopback SSH server exited unexpectedly: {server_result:?}");
        }
        client_result = client_work => client_result?,
    }
    anyhow::ensure!(
        window_changes
            .lock()
            .expect("window change lock is not poisoned")
            .contains(&(120, 40)),
        "the SSH server did not receive the PTY resize"
    );
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn terminal_cached_sftp_reads_a_small_file_from_concurrent_preview_requests()
-> anyhow::Result<()> {
    let host_key = PrivateKey::random(&mut rng(), Algorithm::Ed25519)?;
    let fingerprint = ssh_sha256_fingerprint(host_key.public_key());
    let config = Arc::new(server::Config {
        keys: vec![host_key],
        inactivity_timeout: Some(Duration::from_secs(10)),
        ..Default::default()
    });
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let user_key = PrivateKey::random(&mut rng(), Algorithm::Ed25519)?;
    let user_key_contents = user_key
        .to_openssh(russh::keys::ssh_key::LineEnding::LF)?
        .to_string();
    let mut server = TestServer {
        authorized_key: Some(user_key.public_key().clone()),
        ..Default::default()
    };
    let server_future = server.run_on_socket(config, &listener);
    tokio::pin!(server_future);

    let client_work = async {
        let (control, _output) = open_terminal(TerminalOpenRequest {
            hostname: "127.0.0.1",
            port: address.port(),
            username: "phase0",
            authentication: Authentication::PrivateKey {
                contents: user_key_contents,
                passphrase: None,
            },
            confirmed_pins: HashMap::from([("127.0.0.1".to_owned(), fingerprint)]),
            timeout_duration: Duration::from_secs(3),
            columns: 100,
            rows: 32,
        })
        .await
        .map_err(|error| anyhow::anyhow!("open a pinned terminal session: {error:?}"))?;

        let (first_session, second_session) = tokio::join!(
            control.open_sftp_session(Duration::from_secs(3)),
            control.open_sftp_session(Duration::from_secs(3)),
        );
        let first_session = first_session?;
        let second_session = second_session?;
        anyhow::ensure!(
            Arc::ptr_eq(&first_session, &second_session),
            "concurrent preview requests did not reuse the cached SFTP session"
        );
        first_session
            .write("/roundtrip.txt", b"small preview contents")
            .await
            .context("seed the loopback preview file")?;

        let (first_read, second_read) = tokio::join!(
            termarc_ssh::read_remote_text_file_on_session(
                &first_session,
                "/roundtrip.txt",
                Duration::from_secs(3),
            ),
            termarc_ssh::read_remote_text_file_on_session(
                &second_session,
                "/roundtrip.txt",
                Duration::from_secs(3),
            ),
        );
        anyhow::ensure!(
            first_read? == "small preview contents" && second_read? == "small preview contents",
            "concurrent preview requests did not both return the file contents"
        );
        control.close().await?;
        Ok::<(), anyhow::Error>(())
    };

    tokio::select! {
        server_result = &mut server_future => {
            anyhow::bail!("loopback SSH server exited unexpectedly: {server_result:?}");
        }
        client_result = client_work => client_result?,
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn local_forward_tunnels_tcp_through_pinned_ssh_and_stops_on_request() -> anyhow::Result<()> {
    let host_key = PrivateKey::random(&mut rng(), Algorithm::Ed25519)?;
    let fingerprint = ssh_sha256_fingerprint(host_key.public_key());
    let config = Arc::new(server::Config {
        keys: vec![host_key],
        inactivity_timeout: Some(Duration::from_secs(10)),
        ..Default::default()
    });
    let ssh_listener = TcpListener::bind("127.0.0.1:0").await?;
    let ssh_address = ssh_listener.local_addr()?;
    let mut server = TestServer::default();
    let server_future = server.run_on_socket(config, &ssh_listener);
    tokio::pin!(server_future);

    let echo_listener = TcpListener::bind("127.0.0.1:0").await?;
    let echo_address = echo_listener.local_addr()?;
    let echo_server = tokio::spawn(async move {
        let (mut stream, _) = echo_listener.accept().await?;
        let mut payload = [0_u8; 7];
        stream.read_exact(&mut payload).await?;
        stream.write_all(&payload).await?;
        anyhow::Ok(())
    });

    let client_work = async {
        let unpinned = open_local_forward(LocalForwardOpenRequest {
            hostname: "127.0.0.1",
            port: ssh_address.port(),
            username: "phase0",
            authentication: Authentication::Password("phase0-test".to_owned()),
            confirmed_pins: HashMap::new(),
            timeout_duration: Duration::from_secs(3),
            local_port: 0,
            remote_host: "127.0.0.1",
            remote_port: echo_address.port(),
        })
        .await;
        anyhow::ensure!(
            matches!(unpinned, Err(LocalForwardOpenError::HostKeyRejected { .. })),
            "local forwarding must reject an unpinned SSH host"
        );

        let (control, bind_address) = open_local_forward(LocalForwardOpenRequest {
            hostname: "127.0.0.1",
            port: ssh_address.port(),
            username: "phase0",
            authentication: Authentication::Password("phase0-test".to_owned()),
            confirmed_pins: HashMap::from([("ssh-ed25519".to_owned(), fingerprint.clone())]),
            timeout_duration: Duration::from_secs(3),
            local_port: 0,
            remote_host: "127.0.0.1",
            remote_port: echo_address.port(),
        })
        .await
        .map_err(|error| anyhow::anyhow!("open local SSH forward: {error:?}"))?;
        anyhow::ensure!(
            bind_address.ip().is_loopback(),
            "forward must bind to loopback"
        );

        let occupied_port = open_local_forward(LocalForwardOpenRequest {
            hostname: "127.0.0.1",
            port: ssh_address.port(),
            username: "phase0",
            authentication: Authentication::Password("phase0-test".to_owned()),
            confirmed_pins: HashMap::from([("ssh-ed25519".to_owned(), fingerprint)]),
            timeout_duration: Duration::from_secs(3),
            local_port: bind_address.port(),
            remote_host: "127.0.0.1",
            remote_port: echo_address.port(),
        })
        .await;
        anyhow::ensure!(
            matches!(occupied_port, Err(LocalForwardOpenError::Failed(_))),
            "an occupied local port must be rejected"
        );

        let mut local = TcpStream::connect(bind_address).await?;
        local.write_all(b"forward").await?;
        let mut response = [0_u8; 7];
        timeout(Duration::from_secs(3), local.read_exact(&mut response))
            .await
            .context("wait for forwarded TCP response")??;
        anyhow::ensure!(response == *b"forward", "forwarded payload must round trip");
        echo_server.await??;

        control.stop().await?;
        anyhow::ensure!(
            TcpStream::connect(bind_address).await.is_err(),
            "stopped forward must release its local listener"
        );
        Ok::<_, anyhow::Error>(())
    };

    tokio::select! {
        result = &mut server_future => Err(anyhow::anyhow!("loopback SSH server exited early: {result:?}")),
        result = client_work => result,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dynamic_socks_forwards_a_domain_request_through_pinned_ssh() -> anyhow::Result<()> {
    let host_key = PrivateKey::random(&mut rng(), Algorithm::Ed25519)?;
    let fingerprint = ssh_sha256_fingerprint(host_key.public_key());
    let config = Arc::new(server::Config {
        keys: vec![host_key],
        inactivity_timeout: Some(Duration::from_secs(10)),
        ..Default::default()
    });
    let ssh_listener = TcpListener::bind("127.0.0.1:0").await?;
    let ssh_address = ssh_listener.local_addr()?;
    let mut server = TestServer::default();
    let server_future = server.run_on_socket(config, &ssh_listener);
    tokio::pin!(server_future);

    let echo_listener = TcpListener::bind("127.0.0.1:0").await?;
    let echo_address = echo_listener.local_addr()?;
    let echo_server = tokio::spawn(async move {
        let (mut stream, _) = echo_listener.accept().await?;
        let mut payload = [0_u8; 5];
        stream.read_exact(&mut payload).await?;
        stream.write_all(&payload).await?;
        anyhow::Ok(())
    });

    let client_work = async {
        let unpinned = open_dynamic_socks(DynamicSocksOpenRequest {
            hostname: "127.0.0.1",
            port: ssh_address.port(),
            username: "phase0",
            authentication: Authentication::Password("phase0-test".to_owned()),
            confirmed_pins: HashMap::new(),
            timeout_duration: Duration::from_secs(3),
            local_port: 0,
        })
        .await;
        anyhow::ensure!(
            matches!(unpinned, Err(LocalForwardOpenError::HostKeyRejected { .. })),
            "dynamic SOCKS forwarding must reject an unpinned SSH host"
        );

        let (control, proxy_address) = open_dynamic_socks(DynamicSocksOpenRequest {
            hostname: "127.0.0.1",
            port: ssh_address.port(),
            username: "phase0",
            authentication: Authentication::Password("phase0-test".to_owned()),
            confirmed_pins: HashMap::from([("ssh-ed25519".to_owned(), fingerprint)]),
            timeout_duration: Duration::from_secs(3),
            local_port: 0,
        })
        .await
        .map_err(|error| anyhow::anyhow!("open dynamic SOCKS forward: {error:?}"))?;
        anyhow::ensure!(
            proxy_address.ip().is_loopback(),
            "SOCKS proxy must bind to loopback"
        );

        let mut client = TcpStream::connect(proxy_address).await?;
        client.write_all(&[5, 1, 0]).await?;
        let mut method_reply = [0_u8; 2];
        timeout(Duration::from_secs(3), client.read_exact(&mut method_reply))
            .await
            .context("wait for SOCKS method reply")??;
        anyhow::ensure!(
            method_reply == [5, 0],
            "SOCKS proxy must select no-auth on loopback"
        );

        let domain = b"127.0.0.1";
        let mut request = vec![5, 1, 0, 3, domain.len() as u8];
        request.extend_from_slice(domain);
        request.extend_from_slice(&echo_address.port().to_be_bytes());
        client.write_all(&request).await?;
        let mut connect_reply = [0_u8; 10];
        timeout(
            Duration::from_secs(3),
            client.read_exact(&mut connect_reply),
        )
        .await
        .context("wait for SOCKS connect reply")??;
        anyhow::ensure!(
            connect_reply[0..2] == [5, 0],
            "SOCKS connect should succeed"
        );

        client.write_all(b"socks").await?;
        let mut response = [0_u8; 5];
        timeout(Duration::from_secs(3), client.read_exact(&mut response))
            .await
            .context("wait for SOCKS tunneled response")??;
        anyhow::ensure!(
            response == *b"socks",
            "SOCKS tunneled bytes must round trip"
        );
        echo_server.await??;

        control.stop().await?;
        anyhow::ensure!(
            TcpStream::connect(proxy_address).await.is_err(),
            "stopped SOCKS proxy must release its local listener"
        );
        Ok::<_, anyhow::Error>(())
    };

    tokio::select! {
        result = &mut server_future => Err(anyhow::anyhow!("loopback SSH server exited early: {result:?}")),
        result = client_work => result,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_forward_tunnels_a_loopback_listener_to_the_local_target_and_cancels_it()
-> anyhow::Result<()> {
    let host_key = PrivateKey::random(&mut rng(), Algorithm::Ed25519)?;
    let fingerprint = ssh_sha256_fingerprint(host_key.public_key());
    let config = Arc::new(server::Config {
        keys: vec![host_key],
        inactivity_timeout: Some(Duration::from_secs(10)),
        ..Default::default()
    });
    let ssh_listener = TcpListener::bind("127.0.0.1:0").await?;
    let ssh_address = ssh_listener.local_addr()?;
    let mut server = TestServer::default();
    let server_future = server.run_on_socket(config, &ssh_listener);
    tokio::pin!(server_future);

    let target_listener = TcpListener::bind("127.0.0.1:0").await?;
    let target_address = target_listener.local_addr()?;
    let echo_server = tokio::spawn(async move {
        let (mut stream, _) = target_listener.accept().await?;
        let mut payload = [0_u8; 6];
        stream.read_exact(&mut payload).await?;
        stream.write_all(&payload).await?;
        anyhow::Ok(())
    });

    let client_work = async {
        let unpinned = open_remote_forward(RemoteForwardOpenRequest {
            hostname: "127.0.0.1",
            port: ssh_address.port(),
            username: "phase0",
            authentication: Authentication::Password("phase0-test".to_owned()),
            confirmed_pins: HashMap::new(),
            timeout_duration: Duration::from_secs(3),
            remote_bind_address: "127.0.0.1",
            remote_port: 0,
            local_host: "127.0.0.1",
            local_port: target_address.port(),
        })
        .await;
        let unpinned_error = match unpinned {
            Ok(_) => anyhow::bail!("remote forwarding accepted an unpinned SSH host"),
            Err(error) => error,
        };
        anyhow::ensure!(
            matches!(
                unpinned_error,
                LocalForwardOpenError::HostKeyRejected { .. }
            ),
            "remote forwarding must reject an unpinned SSH host, got {unpinned_error:?}"
        );

        let (control, assigned_port) = open_remote_forward(RemoteForwardOpenRequest {
            hostname: "127.0.0.1",
            port: ssh_address.port(),
            username: "phase0",
            authentication: Authentication::Password("phase0-test".to_owned()),
            confirmed_pins: HashMap::from([("ssh-ed25519".to_owned(), fingerprint)]),
            timeout_duration: Duration::from_secs(3),
            remote_bind_address: "127.0.0.1",
            remote_port: 0,
            local_host: "127.0.0.1",
            local_port: target_address.port(),
        })
        .await
        .map_err(|error| anyhow::anyhow!("open remote SSH forward: {error:?}"))?;
        anyhow::ensure!(
            assigned_port != 0,
            "SSH server must return an allocated port"
        );

        let mut remote_client = TcpStream::connect(("127.0.0.1", assigned_port)).await?;
        remote_client.write_all(b"remote").await?;
        let mut response = [0_u8; 6];
        timeout(
            Duration::from_secs(3),
            remote_client.read_exact(&mut response),
        )
        .await
        .context("wait for reverse-forwarded response")??;
        anyhow::ensure!(
            response == *b"remote",
            "remote forwarded bytes must round trip"
        );
        echo_server.await??;

        control.stop().await?;
        anyhow::ensure!(
            TcpStream::connect(("127.0.0.1", assigned_port))
                .await
                .is_err(),
            "stopped remote forward must release the server-side listener"
        );
        Ok::<_, anyhow::Error>(())
    };

    tokio::select! {
        result = &mut server_future => Err(anyhow::anyhow!("loopback SSH server exited early: {result:?}")),
        result = client_work => result,
    }
}
