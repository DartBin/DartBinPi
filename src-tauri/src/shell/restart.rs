use std::{
    ffi::OsString,
    io::{self, Read},
    process::{ChildStdin, Command, Stdio},
    sync::Mutex,
};

use tauri::{AppHandle, Manager};

const HELPER_ARG: &str = "--dartbin-relaunch-helper";
static EXIT_PIPE: Mutex<Option<ChildStdin>> = Mutex::new(None);

pub fn is_requested() -> bool {
    EXIT_PIPE.lock().is_ok_and(|pipe| pipe.is_some())
}

pub fn request(app: &AppHandle) -> Result<(), String> {
    let mut pipe = EXIT_PIPE.lock().map_err(|error| error.to_string())?;
    if pipe.is_some() {
        return Ok(());
    }

    let binary = tauri::process::current_binary(&app.env()).map_err(|error| error.to_string())?;
    let arguments = app
        .env()
        .args_os
        .into_iter()
        .skip(1)
        .filter(|arg| arg != super::AUTOSTART_ARG);
    let mut helper = Command::new(&binary);
    helper
        .arg(HELPER_ARG)
        .arg(std::process::id().to_string())
        .arg(&binary)
        .args(arguments)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        helper.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    let mut helper = helper.spawn().map_err(|error| error.to_string())?;
    // A static owns the pipe until the OS closes it on process exit. Tauri's
    // Exit event saves window state and stops the old server before that point.
    *pipe = helper.stdin.take();
    drop(pipe);
    app.exit(0);
    Ok(())
}

fn wait_for_exit_signal(mut pipe: impl Read) -> io::Result<()> {
    match pipe.read(&mut [0])? {
        0 => Ok(()),
        _ => Err(io::Error::other("Unexpected relaunch data")),
    }
}

#[cfg(unix)]
fn after_parent_exits(pid: u32, pipe: impl Read) -> io::Result<()> {
    use std::{
        thread,
        time::{Duration, Instant},
    };

    wait_for_exit_signal(pipe)?;
    let deadline = Instant::now() + Duration::from_secs(10);
    while unsafe { libc::getppid() } as u32 == pid {
        if Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "Previous app is still running",
            ));
        }
        thread::sleep(Duration::from_millis(10));
    }
    Ok(())
}

#[cfg(windows)]
fn after_parent_exits(pid: u32, pipe: impl Read) -> io::Result<()> {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, WAIT_OBJECT_0},
        System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
    };

    let parent = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
    let result = wait_for_exit_signal(pipe);
    if parent.is_null() {
        // The helper can be scheduled after its parent has already exited.
        return result;
    }
    let exited = result.is_ok() && unsafe { WaitForSingleObject(parent, 10_000) } == WAIT_OBJECT_0;
    unsafe { CloseHandle(parent) };
    result?;
    if !exited {
        return Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "Previous app is still running",
        ));
    }
    Ok(())
}

fn relaunch(
    pid: u32,
    binary: OsString,
    arguments: impl Iterator<Item = OsString>,
) -> io::Result<()> {
    after_parent_exits(pid, io::stdin())?;
    let mut command = Command::new(binary);
    command.args(arguments).stdin(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        Err(command.exec())
    }
    #[cfg(windows)]
    {
        command.spawn().map(drop)
    }
}

pub fn run_helper_if_requested() {
    let mut args = std::env::args_os().skip(1);
    if !args.next().is_some_and(|arg| arg == HELPER_ARG) {
        return;
    }
    let pid = args.next().and_then(|arg| arg.to_str()?.parse().ok());
    let result = match (pid, args.next()) {
        (Some(pid), Some(binary)) => relaunch(pid, binary, args),
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Incomplete relaunch arguments",
        )),
    };
    std::process::exit(if result.is_ok() { 0 } else { 1 });
}
