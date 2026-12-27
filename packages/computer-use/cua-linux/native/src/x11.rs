//! Load XCB only for a local X11 session. XIDs are discovery hints, never grants.
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::ptr;

#[link(name = "dl")]
extern "C" {
    fn dlopen(file: *const c_char, flags: c_int) -> *mut c_void;
    fn dlsym(handle: *mut c_void, name: *const c_char) -> *mut c_void;
    fn dlclose(handle: *mut c_void) -> c_int;
    fn free(ptr: *mut c_void);
}

pub(crate) struct Library(*mut c_void);
impl Library {
    pub fn open(name: &CStr) -> Option<Self> {
        let handle = unsafe { dlopen(name.as_ptr(), 2) };
        if handle.is_null() { None } else { Some(Self(handle)) }
    }
    pub unsafe fn symbol(&self, key: &CStr) -> Option<*mut c_void> {
        let sym = dlsym(self.0, key.as_ptr());
        (!sym.is_null()).then_some(sym)
    }
}
impl Drop for Library {
    fn drop(&mut self) { unsafe { dlclose(self.0); } }
}

#[repr(C)]
struct ScreenIterator { data: *const u32, rem: c_int, index: c_int }
#[repr(C)]
#[derive(Clone, Copy)]
struct Cookie { sequence: u32 }
type Conn = *mut c_void;

fn valid_payload(format: u8, kind: u32, after: u32, count: u32, words: u32) -> bool {
    format == 32 && kind == 33 && after == 0 && count <= 4096 && count == words
}

pub fn client_list(display: &str) -> Option<Vec<u32>> {
    if !super::local_display(display) { return None; }
    let name = CString::new(display).ok()?;
    let lib = Library::open(c"libxcb.so.1")?;
    // Resolve the complete ABI before acquiring any X resources.
    macro_rules! load {
        ($symbol:expr, $ty:ty) => { std::mem::transmute::<*mut c_void, $ty>(lib.symbol($symbol)?) }
    }
    unsafe {
        let connect = load!(c"xcb_connect", unsafe extern "C" fn(*const c_char,*mut c_int)->Conn);
        let error = load!(c"xcb_connection_has_error", unsafe extern "C" fn(Conn)->c_int);
        let disconnect = load!(c"xcb_disconnect", unsafe extern "C" fn(Conn));
        let setup = load!(c"xcb_get_setup", unsafe extern "C" fn(Conn)->*const c_void);
        let screens = load!(c"xcb_setup_roots_iterator", unsafe extern "C" fn(*const c_void)->ScreenIterator);
        let intern = load!(c"xcb_intern_atom", unsafe extern "C" fn(Conn,u8,u16,*const c_char)->Cookie);
        let atom_reply = load!(c"xcb_intern_atom_reply", unsafe extern "C" fn(Conn,Cookie,*mut *mut c_void)->*mut u32);
        let get = load!(c"xcb_get_property", unsafe extern "C" fn(Conn,u8,u32,u32,u32,u32,u32)->Cookie);
        let reply = load!(c"xcb_get_property_reply", unsafe extern "C" fn(Conn,Cookie,*mut *mut c_void)->*mut u32);
        let conn = connect(name.as_ptr(),ptr::null_mut());
        if conn.is_null() { return None; }
        let result = (|| {
            if error(conn) != 0 { return None; }
            let info = setup(conn);
            if info.is_null() { return None; }
            let roots = screens(info);
            if roots.rem != 1 || roots.data.is_null() { return None; }
            let key = c"_NET_CLIENT_LIST_STACKING";
            let cookie = intern(conn,1,key.to_bytes().len() as u16,key.as_ptr());
            let atom = atom_reply(conn,cookie,ptr::null_mut());
            if atom.is_null() { return None; }
            let id = *atom.add(2);
            free(atom.cast());
            if id == 0 { return None; }
            let request = get(conn,0,*roots.data,id,33,0,4096);
            let data = reply(conn,request,ptr::null_mut());
            if data.is_null() { return None; }
            // xcb_get_property_reply_t is a 32-byte header, followed by value_len items.
            let count = *data.add(4);
            let valid = valid_payload(*data.cast::<u8>().add(1),*data.add(2),*data.add(3),count,*data.add(1));
            let ids = valid.then(|| std::slice::from_raw_parts(data.add(8),count as usize).to_vec());
            free(data.cast());
            ids
        })();
        disconnect(conn);
        result
    }
}

#[test]
fn reject_truncated_or_non_window_properties() {
    assert!(valid_payload(32,33,0,2,2));
    assert!(!valid_payload(32,33,1,2,2));
    assert!(!valid_payload(32,33,0,5,2));
    assert!(!valid_payload(8,33,0,2,2));
    assert!(!valid_payload(32,33,0,4097,4097));
}
