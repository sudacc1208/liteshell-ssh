//! 传输断点由 Windows 当前用户直接保护，不创建额外的凭据条目

use std::io;

/// 保护非空断点元数据，仅将返回的密文交给持久化层
pub fn protect_transfer_checkpoint(input: &[u8]) -> io::Result<Vec<u8>> {
    transform(input, Operation::Protect)
}

/// 解开当前用户保存的断点，调用方仍需校验数据结构和传输上下文
pub fn unprotect_transfer_checkpoint(input: &[u8]) -> io::Result<Vec<u8>> {
    transform(input, Operation::Unprotect)
}

enum Operation {
    Protect,
    Unprotect,
}

#[cfg(not(windows))]
fn transform(_: &[u8], _: Operation) -> io::Result<Vec<u8>> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "传输断点保护需要 Windows DPAPI",
    ))
}

#[cfg(windows)]
fn transform(input: &[u8], operation: Operation) -> io::Result<Vec<u8>> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
        },
    };
    use zeroize::Zeroize;

    fn blob(bytes: &[u8]) -> io::Result<CRYPT_INTEGER_BLOB> {
        if bytes.is_empty() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "断点数据为空"));
        }
        Ok(CRYPT_INTEGER_BLOB {
            cbData: u32::try_from(bytes.len())
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "断点数据过长"))?,
            pbData: bytes.as_ptr().cast_mut(),
        })
    }

    let data = blob(input)?;
    // 固定用途标识随格式版本保持稳定，不作为密码使用
    let purpose = blob(b"dev.termarc.desktop/LiteShell/transfer-checkpoint/v1")?;
    let mut output = CRYPT_INTEGER_BLOB::default();
    // SAFETY: 两个输入缓冲区在同步调用期间均有效且只读。禁止弹窗，并保留当前用户作用域
    let success = unsafe {
        match operation {
            Operation::Protect => CryptProtectData(
                &data,
                null(),
                &purpose,
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            ),
            Operation::Unprotect => CryptUnprotectData(
                &data,
                null_mut(),
                &purpose,
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            ),
        }
    };
    if success == 0 {
        return Err(io::Error::last_os_error());
    }

    let len = output.cbData as usize;
    let result = if output.pbData.is_null() || len == 0 || len > isize::MAX as usize {
        Err(io::Error::new(io::ErrorKind::InvalidData, "断点数据无效"))
    } else {
        // SAFETY: 成功后 DPAPI 交付独占的 cbData 字节，复制后清除系统缓冲区中的副本
        let bytes = unsafe { std::slice::from_raw_parts_mut(output.pbData, len) };
        let data = bytes.to_vec();
        bytes.zeroize();
        Ok(data)
    };
    // SAFETY: DPAPI 分配的结果只能由 LocalFree 释放，调用后不再访问
    unsafe { LocalFree(output.pbData.cast()) };
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn checkpoint_round_trips_binary_metadata() -> io::Result<()> {
        let original = b"test-transfer\0\x01\xff\0fixture";
        let protected = protect_transfer_checkpoint(original)?;
        assert_ne!(protected, original);
        assert_eq!(unprotect_transfer_checkpoint(&protected)?, original);
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn checkpoint_rejects_empty_plaintext_and_damaged_blobs() -> io::Result<()> {
        let plain = b"fixture-checkpoint";
        assert!(protect_transfer_checkpoint(&[]).is_err());
        assert!(unprotect_transfer_checkpoint(&[]).is_err());
        assert!(unprotect_transfer_checkpoint(plain).is_err());
        let mut protected = protect_transfer_checkpoint(plain)?;
        assert!(unprotect_transfer_checkpoint(&protected[..protected.len() / 2]).is_err());
        *protected.last_mut().unwrap() ^= 1;
        assert!(unprotect_transfer_checkpoint(&protected).is_err());
        Ok(())
    }

    #[cfg(not(windows))]
    #[test]
    fn unsupported_targets_never_fall_back_to_plaintext() {
        for operation in [protect_transfer_checkpoint, unprotect_transfer_checkpoint] {
            assert_eq!(
                operation(b"fixture").unwrap_err().kind(),
                io::ErrorKind::Unsupported
            );
        }
    }
}
