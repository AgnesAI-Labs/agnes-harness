use std::env;
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::path::Path;
use std::process::ExitCode;

mod x11;
mod atspi;

#[derive(Debug, PartialEq)]
enum Backend { Wayland, X11, Unavailable }

fn choose(session: &str, wayland: bool, x11: bool) -> Backend {
    match (session, wayland, x11) {
        ("wayland", true, _) => Backend::Wayland,
        ("x11", false, true) => Backend::X11,
        _ => Backend::Unavailable,
    }
}

fn local_display(name: &str) -> bool {
    matches!(name.strip_prefix(':'), Some(n) if n.parse::<u16>().is_ok() && n.bytes().all(|b| b.is_ascii_digit()))
}

fn wayland_socket(runtime: &str, name: &str) -> bool {
    let base = Path::new(runtime);
    if !base.is_absolute() || !name.starts_with("wayland-") || name.contains('/') { return false; }
    let Ok(dir) = base.symlink_metadata() else { return false };
    let Ok(socket) = base.join(name).symlink_metadata() else { return false };
    let Ok(process) = std::fs::metadata("/proc/self") else { return false };
    dir.is_dir() && dir.mode() & 0o077 == 0 && dir.uid() == process.uid()
        && socket.file_type().is_socket() && socket.uid() == dir.uid()
}

fn probe() {
    let var = |name| env::var(name).unwrap_or_default();
    let wl = var("WAYLAND_DISPLAY");
    let display = var("DISPLAY");
    let backend = choose(&var("XDG_SESSION_TYPE"), !wl.is_empty(), local_display(&display));
    let name = match backend {
        Backend::Wayland if wayland_socket(&var("XDG_RUNTIME_DIR"), &wl) => "wayland",
        Backend::X11 if x11::client_list(&display).is_some() => "x11",
        _ => "unavailable",
    };
    // A compositor socket is not consent, and no input proof is available here.
    println!(r#"{{"backend":"{name}","atspiLibrary":{},"portalGrant":false,"input":false}}"#, atspi::available());
}

fn main() -> ExitCode {
    let args: Vec<_> = env::args_os().skip(1).collect();
    if args.len() != 1 { return ExitCode::from(77); }
    if args[0] == "--probe" { probe(); }
    else if args[0] == "--self-test" {
        assert_eq!(choose("wayland", false, true), Backend::Unavailable);
        println!("agh-cu-v1");
    } else { return ExitCode::from(77); }
    ExitCode::SUCCESS
}

#[test]
fn no_xwayland_or_remote_fallback() {
    assert_eq!(choose("wayland", true, true), Backend::Wayland);
    assert_eq!(choose("x11", true, true), Backend::Unavailable);
    assert_eq!(choose("wayland", false, true), Backend::Unavailable);
    assert_eq!(choose("", false, true), Backend::Unavailable);
    assert_eq!(choose("x11", false, true), Backend::X11);
    assert!(!local_display("host:0"));
    assert!(local_display(":12"));
}
