use crate::x11::Library;

pub fn available() -> bool {
    let Some(lib) = Library::open(c"libatspi.so.0") else { return false };
    [c"atspi_init", c"atspi_get_desktop", c"atspi_accessible_get_child_at_index",
        c"atspi_accessible_get_process_id"].iter().all(|name| unsafe { lib.symbol(name).is_some() })
}

// AT-SPI uses Unicode scalar offsets, unlike AX and UIA. Require an exact,
// unique match including overlapping occurrences before selecting text.
pub fn selection(value: &str, needle: &str) -> Option<(i32,i32)> {
    if needle.is_empty() || value.len() > 65536 { return None; }
    let pos = value.find(needle)?;
    if value.rfind(needle)? != pos { return None; }
    let start = value[..pos].chars().count() as i32;
    Some((start,start + needle.chars().count() as i32))
}

#[test]
fn unicode_offsets_are_not_bytes_or_utf16() {
    assert_eq!(selection("🦀你好","你"),Some((1,2)));
    assert_eq!(selection("aaa","aa"),None);
    assert_eq!(selection("value",""),None);
}
