//! 合并高频传输进度，避免每个数据块都触发 WebView 刷新

use std::time::Duration;
use termarc_ssh::SftpTransferProgress;
use tokio::{
    sync::mpsc::Receiver,
    time::{Instant, timeout_at},
};

const REFRESH_INTERVAL: Duration = Duration::from_millis(100);

/// 首条进度立即显示，间隔内只保留最新一条，传输结束时立即发出最后的进度
pub(super) async fn relay(
    mut receiver: Receiver<SftpTransferProgress>,
    mut publish: impl FnMut(SftpTransferProgress) -> bool,
) {
    let mut next_refresh = Instant::now();
    while let Some(mut latest) = receiver.recv().await {
        while Instant::now() < next_refresh {
            match timeout_at(next_refresh, receiver.recv()).await {
                Ok(Some(update)) => latest = update,
                Ok(None) | Err(_) => break,
            }
        }
        if !publish(latest) {
            break;
        }
        next_refresh = Instant::now() + REFRESH_INTERVAL;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc;

    fn progress(bytes: u64) -> SftpTransferProgress {
        SftpTransferProgress {
            transferred_bytes: bytes,
            total_bytes: None,
        }
    }

    #[tokio::test]
    async fn burst_keeps_initial_and_final_progress() {
        let (sender, receiver) = mpsc::channel(32);
        for bytes in 0..32 {
            sender.send(progress(bytes)).await.unwrap();
        }
        drop(sender);
        let mut updates = Vec::new();
        relay(receiver, |update| {
            updates.push(update);
            true
        })
        .await;
        assert_eq!(updates, [progress(0), progress(31)]);
    }

    #[tokio::test]
    async fn stalled_transfer_flushes_pending_progress_and_stops_when_view_closes() {
        let (sender, receiver) = mpsc::channel(4);
        let (display, mut updates) = mpsc::unbounded_channel();
        let task = tokio::spawn(relay(receiver, move |update| {
            display.send(update).unwrap();
            update.transferred_bytes == 0
        }));
        for bytes in [0, 10, 20] {
            sender.send(progress(bytes)).await.unwrap();
        }
        tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .expect("progress should flush without another chunk")
            .unwrap();
        assert_eq!(updates.recv().await, Some(progress(0)));
        assert_eq!(updates.recv().await, Some(progress(20)));
        assert!(sender.is_closed());
    }
}
