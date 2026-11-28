//! Minimal stub for wasm32-unknown-unknown.
//!
//! The terminal I/O backends that use real file descriptors are compiled out
//! on wasm; this module only provides the type surface required by the
//! platform-independent part of the crate.

use crate::{
    AsRawFileDescriptor, Error, FileDescriptor, IntoRawFileDescriptor, OwnedHandle, Result,
    StdioDescriptor,
};
use std::time::Duration;

pub type RawFileDescriptor = i32;
pub type SocketDescriptor = i32;
pub(crate) type HandleType = ();

pub const POLLIN: i16 = 0x0001;
pub const POLLOUT: i16 = 0x0004;
pub const POLLERR: i16 = 0x0008;
pub const POLLHUP: i16 = 0x0010;

#[allow(non_camel_case_types)]
#[derive(Clone, Copy, Debug, Default)]
pub struct pollfd {
    pub fd: RawFileDescriptor,
    pub events: i16,
    pub revents: i16,
}

fn unsupported() -> Error {
    Error::Io(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "file descriptors are not available in WebAssembly",
    ))
}

impl Drop for OwnedHandle {
    fn drop(&mut self) {}
}

impl OwnedHandle {
    pub(crate) fn probe_handle_type(_handle: RawFileDescriptor) -> HandleType {}
}

impl OwnedHandle {
    pub(crate) fn dup_impl<F: AsRawFileDescriptor>(
        _f: &F,
        _handle_type: HandleType,
    ) -> Result<Self> {
        Err(unsupported())
    }
}

impl std::io::Read for FileDescriptor {
    fn read(&mut self, _buf: &mut [u8]) -> std::io::Result<usize> {
        Err(std::io::ErrorKind::Unsupported.into())
    }
}

impl std::io::Write for FileDescriptor {
    fn write(&mut self, _buf: &[u8]) -> std::io::Result<usize> {
        Err(std::io::ErrorKind::Unsupported.into())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl FileDescriptor {
    pub(crate) fn as_stdio_impl(&self) -> Result<std::process::Stdio> {
        Err(unsupported())
    }

    pub(crate) fn into_stdio_impl(self) -> std::process::Stdio {
        std::process::Stdio::null()
    }

    pub(crate) fn as_file_impl(&self) -> Result<std::fs::File> {
        Err(unsupported())
    }

    pub(crate) fn set_non_blocking_impl(&mut self, _non_blocking: bool) -> Result<()> {
        Err(unsupported())
    }

    pub(crate) fn redirect_stdio_impl<F: AsRawFileDescriptor>(
        _f: &F,
        _stdio: StdioDescriptor,
    ) -> Result<Self> {
        Err(unsupported())
    }
}

impl AsRawFileDescriptor for OwnedHandle {
    fn as_raw_file_descriptor(&self) -> RawFileDescriptor {
        self.handle
    }
}

impl AsRawFileDescriptor for i32 {
    fn as_raw_file_descriptor(&self) -> RawFileDescriptor {
        *self
    }
}

impl IntoRawFileDescriptor for i32 {
    fn into_raw_file_descriptor(self) -> RawFileDescriptor {
        self
    }
}

pub(crate) fn poll_impl(_pfd: &mut [pollfd], _duration: Option<Duration>) -> Result<usize> {
    Err(unsupported())
}

pub(crate) fn socketpair_impl() -> Result<(FileDescriptor, FileDescriptor)> {
    Err(unsupported())
}
