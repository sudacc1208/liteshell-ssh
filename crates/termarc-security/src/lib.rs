//! Windows 凭据管理器保护 SSH 秘密，DPAPI 保护文件断点元数据

mod transfer_checkpoint;
pub use transfer_checkpoint::{protect_transfer_checkpoint, unprotect_transfer_checkpoint};

#[cfg(windows)]
mod transfer_marker;
#[cfg(windows)]
pub use transfer_marker::TransferMarker;

use std::sync::atomic::{AtomicU64, Ordering};

use keyring::{Entry, Error, Result};

const SERVICE_NAME: &str = "dev.termarc.desktop";
const CHUNK_CHAR_LIMIT: usize = 512;
const MANIFEST_PREFIX: &str = "termarc-secret-v1:";
static GENERATION_COUNTER: AtomicU64 = AtomicU64::new(0);

/// 按不透明引用将秘密分块保存到当前 Windows 用户凭据库
pub fn store_secret(reference: &str, secret: &str) -> Result<()> {
    let old_manifest = read_raw(reference)?.and_then(|value| parse_manifest(&value));
    let generation = format!(
        "{}-{}-{}",
        std::process::id(),
        now_nanos(),
        GENERATION_COUNTER.fetch_add(1, Ordering::Relaxed)
    );
    let chunks: Vec<String> = secret
        .chars()
        .collect::<Vec<_>>()
        .chunks(CHUNK_CHAR_LIMIT)
        .map(|chunk| chunk.iter().collect())
        .collect();

    for (index, chunk) in chunks.iter().enumerate() {
        if let Err(error) = Entry::new(
            SERVICE_NAME,
            &chunk_reference(reference, &generation, index),
        )
        .and_then(|entry| entry.set_password(chunk))
        {
            delete_generation(reference, &generation, chunks.len());
            return Err(error);
        }
    }

    let manifest = format!("{MANIFEST_PREFIX}{generation}:{}", chunks.len());
    if let Err(error) =
        Entry::new(SERVICE_NAME, reference).and_then(|entry| entry.set_password(&manifest))
    {
        delete_generation(reference, &generation, chunks.len());
        return Err(error);
    }

    if let Some((old_generation, old_count)) = old_manifest {
        delete_generation(reference, &old_generation, old_count);
    }
    Ok(())
}

/// 按不透明引用从当前 Windows 用户凭据库读取秘密
pub fn read_secret(reference: &str) -> Result<String> {
    read_secret_optional(reference)?.ok_or(Error::NoEntry)
}

/// 按不透明引用读取可选秘密；凭据不存在时返回空值
pub fn read_secret_optional(reference: &str) -> Result<Option<String>> {
    let Some(value) = read_raw(reference)? else {
        return Ok(None);
    };
    let Some((generation, count)) = parse_manifest(&value) else {
        return Ok(Some(value));
    };
    let mut secret = String::new();
    for index in 0..count {
        let chunk = Entry::new(
            SERVICE_NAME,
            &chunk_reference(reference, &generation, index),
        )?
        .get_password()?;
        secret.push_str(&chunk);
    }
    Ok(Some(secret))
}

/// 从当前 Windows 用户凭据库删除秘密
pub fn delete_secret(reference: &str) -> Result<()> {
    let manifest = read_raw(reference)?.and_then(|value| parse_manifest(&value));
    delete_entry(reference)?;
    if let Some((generation, count)) = manifest {
        delete_generation(reference, &generation, count);
    }
    Ok(())
}

fn read_raw(reference: &str) -> Result<Option<String>> {
    match Entry::new(SERVICE_NAME, reference)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(Error::NoEntry) => Ok(None),
        Err(error) => Err(error),
    }
}

fn parse_manifest(value: &str) -> Option<(String, usize)> {
    let value = value.strip_prefix(MANIFEST_PREFIX)?;
    let (generation, count) = value.rsplit_once(':')?;
    Some((generation.to_owned(), count.parse().ok()?))
}

fn chunk_reference(reference: &str, generation: &str, index: usize) -> String {
    format!("{reference}:v1:{generation}:{index}")
}

fn delete_generation(reference: &str, generation: &str, count: usize) {
    for index in 0..count {
        let target = chunk_reference(reference, generation, index);
        let _ = delete_entry(&target);
    }
}

fn delete_entry(reference: &str) -> Result<()> {
    match Entry::new(SERVICE_NAME, reference)?.delete_credential() {
        Err(Error::NoEntry) => Ok(()),
        result => result,
    }
}

fn now_nanos() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |duration| duration.as_nanos())
}
