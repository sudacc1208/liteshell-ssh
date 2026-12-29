//! 用每次传输独有的 Windows 内核对象标记活动断点，进程异常退出后由系统释放

use std::{
    io,
    os::windows::io::{FromRawHandle, OwnedHandle},
    ptr::null,
};
use windows_sys::Win32::{
    Foundation::{ERROR_ALREADY_EXISTS, ERROR_FILE_NOT_FOUND, GetLastError},
    System::Threading::{CreateMutexW, OpenMutexW, SYNCHRONIZATION_SYNCHRONIZE},
};

/// 只保留命名对象的句柄，不依赖线程持锁、进程号复用或超时判断
pub struct TransferMarker {
    _handle: OwnedHandle,
}

fn name(kind: &str, id: u128) -> Vec<u16> {
    format!("Global\\LiteShell.Sftp.{kind}.{id:032x}\0")
        .encode_utf16()
        .collect()
}

impl TransferMarker {
    pub fn create(id: u128) -> io::Result<Self> {
        Self::open("checkpoint", id, false)
    }

    // 标记先登记再检查对方，传输和删除同时开始时至少有一方必须退出
    pub fn for_transfer(connection: u128) -> io::Result<Self> {
        let marker = Self::open("transfer", connection, true)?;
        if Self::exists("delete", connection)? {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        Ok(marker)
    }

    pub fn for_deletion(connection: u128) -> io::Result<Self> {
        let marker = Self::open("delete", connection, false)?;
        if Self::exists("transfer", connection)? {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        Ok(marker)
    }

    fn open(kind: &str, id: u128, shared: bool) -> io::Result<Self> {
        let name = name(kind, id);
        // SAFETY: 名称以空字符结束，使用默认访问控制，句柄不继承
        let raw = unsafe { CreateMutexW(null(), 0, name.as_ptr()) };
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: 在任何后续系统调用前读取创建结果，将非空句柄的唯一所有权交给 OwnedHandle
        let (status, handle) = unsafe { (GetLastError(), OwnedHandle::from_raw_handle(raw)) };
        if !shared && status == ERROR_ALREADY_EXISTS {
            return Err(io::ErrorKind::AlreadyExists.into());
        }
        Ok(Self { _handle: handle })
    }

    pub fn is_active(id: u128) -> io::Result<bool> {
        Self::exists("checkpoint", id)
    }

    fn exists(kind: &str, id: u128) -> io::Result<bool> {
        let name = name(kind, id);
        // SAFETY: 只查询已存在的内核对象，名称在调用期间有效
        let raw = unsafe { OpenMutexW(SYNCHRONIZATION_SYNCHRONIZE, 0, name.as_ptr()) };
        if raw.is_null() {
            let error = io::Error::last_os_error();
            return if error.raw_os_error() == Some(ERROR_FILE_NOT_FOUND as i32) {
                Ok(false)
            } else {
                Err(error)
            };
        }
        // SAFETY: OpenMutexW 成功时返回独立句柄，查询后立即关闭
        drop(unsafe { OwnedHandle::from_raw_handle(raw) });
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deletion_waits_for_all_transfers_even_before_the_first_block() -> io::Result<()> {
        let id = u128::from(std::process::id());
        let first = TransferMarker::for_transfer(id)?;
        let second = TransferMarker::for_transfer(id)?;
        assert!(TransferMarker::for_deletion(id).is_err());
        drop(first);
        assert!(TransferMarker::for_deletion(id).is_err());
        drop(second);
        let deleting = TransferMarker::for_deletion(id)?;
        assert!(TransferMarker::for_transfer(id).is_err());
        drop(deleting);
        TransferMarker::for_transfer(id)?;
        Ok(())
    }

    #[test]
    fn marker_is_visible_only_while_the_handle_survives() -> io::Result<()> {
        let id = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let marker = TransferMarker::create(id)?;
        assert!(TransferMarker::is_active(id)?);
        assert!(TransferMarker::create(id).is_err());
        assert!(!TransferMarker::is_active(id + 1)?);
        drop(marker);
        assert!(!TransferMarker::is_active(id)?);
        Ok(())
    }
}
