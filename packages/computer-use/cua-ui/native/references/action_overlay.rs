//! X11 only. The helper owns an unmapped override-redirect overlay and its private
//! connection. Its event loop calls expire before waiting, with the returned timeout.
use crate::x11::Library;
use std::ffi::{c_int, c_ulong, c_void};
use std::time::{Duration, Instant};

type Window = c_ulong;
type Display = *mut c_void;
type Combine = unsafe extern "C" fn(Display, Window, c_int, c_int, c_int, *const Rect, c_int, c_int, c_int);
type Visibility = unsafe extern "C" fn(Display, Window) -> c_int;
type Sync = unsafe extern "C" fn(Display, c_int) -> c_int;

#[repr(C)]
pub struct Rect {
    pub x: i16,
    pub y: i16,
    pub width: u16,
    pub height: u16,
}

pub struct ActionOverlay {
    display: Display,
    window: Window,
    combine: Combine,
    show: Visibility,
    hide: Visibility,
    sync: Sync,
    deadline: Option<Instant>,
    _libs: (Library, Library),
}

impl ActionOverlay {
    /// The display and dedicated overlay must outlive this handle. The helper
    /// installs an X error trap and verifies ShapeInput support before use.
    pub unsafe fn attach(display: Display, window: Window) -> Option<Self> {
        if display.is_null() || window == 0 { return None; }
        let x = Library::open(c"libX11.so.6")?;
        let shape = Library::open(c"libXext.so.6")?;
        Some(Self {
            display, window,
            combine: std::mem::transmute::<*mut c_void, Combine>(shape.symbol(c"XShapeCombineRectangles")?),
            show: std::mem::transmute::<*mut c_void, Visibility>(x.symbol(c"XMapRaised")?),
            hide: std::mem::transmute::<*mut c_void, Visibility>(x.symbol(c"XUnmapWindow")?),
            sync: std::mem::transmute::<*mut c_void, Sync>(x.symbol(c"XSync")?),
            deadline: None,
            _libs: (x, shape),
        })
    }

    /// Raster runs of the admitted marker in local pixels. Verify the empty
    /// input shape, exclusion from target capture and current lease after sync.
    pub fn draw(&mut self, runs: &[Rect], ttl: Duration, verified: impl FnOnce(Window) -> bool) {
        self.clear();
        if runs.is_empty() || runs.len() > 8192 || ttl.is_zero() || ttl > Duration::from_millis(650) {
            return;
        }
        let deadline = Instant::now() + ttl;
        unsafe {
            // ShapeInput = 2, ShapeBounding = 0, ShapeSet = 0, Unsorted = 0.
            (self.combine)(self.display, self.window, 2, 0, 0, std::ptr::null(), 0, 0, 0);
            (self.combine)(self.display, self.window, 0, 0, 0, runs.as_ptr(), runs.len() as c_int, 0, 0);
            (self.sync)(self.display, 0);
            if verified(self.window) && Instant::now() < deadline {
                self.deadline = Some(deadline);
                (self.show)(self.display, self.window);
                (self.sync)(self.display, 0);
            }
        }
    }

    pub fn expire(&mut self) -> Option<Duration> {
        let remaining = self.deadline?.saturating_duration_since(Instant::now());
        if remaining.is_zero() { self.clear(); None } else { Some(remaining) }
    }

    pub fn clear(&mut self) {
        self.deadline = None;
        unsafe {
            (self.hide)(self.display, self.window);
            (self.sync)(self.display, 0);
        }
    }
}

impl Drop for ActionOverlay {
    fn drop(&mut self) { self.clear(); }
}
