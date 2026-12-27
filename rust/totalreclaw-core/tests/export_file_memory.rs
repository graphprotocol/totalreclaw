//! Reading a file of many small values must not take many times its size: an
//! allocation that fails stops the whole host process.

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

use totalreclaw_core::export_file::{read_export_file_json, MAX_ENTRIES};

struct Counting;
static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let live = LIVE.fetch_add(layout.size(), SeqCst) + layout.size();
        PEAK.fetch_max(live, SeqCst);
        System.alloc(layout)
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size(), SeqCst);
        System.dealloc(ptr, layout)
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

const HEAD: &str = r#"{"format":"totalreclaw-export","version":1,"#;
const SIZE: usize = 4 * 1024 * 1024;

/// `{"a":0},` repeated, as the inside of a list.
fn small_objects(bytes: usize) -> String {
    format!("{}0", r#"{"a":0},"#.repeat(bytes / 8))
}

// One test: the counter is of the whole process.
#[test]
fn memory_stays_near_the_size_of_the_file() {
    let entry_of = |bytes| format!(r#"{{"id":"a","text":"t","metadata":{{"l":[{}]}},"stored":{{"l":[{}]}}}}"#, small_objects(bytes), small_objects(bytes));
    let files = [
        // The most entries that are still read: the list of rejected ones is at its longest.
        ("many tiny entries", format!(r#"{HEAD}"facts":[{}]}}"#, vec![r#"{"a":0}"#; MAX_ENTRIES].join(","))),
        ("one huge entry", format!(r#"{HEAD}"facts":[{}]}}"#, entry_of(SIZE / 2))),
        ("many entries with many values", format!(r#"{HEAD}"facts":[{}]}}"#, vec![entry_of(50_000); SIZE / 100_000].join(","))),
        ("many entities", format!(r#"{HEAD}"facts":[{}]}}"#, vec![format!(r#"{{"id":"a","text":"t","entities":[{}0]}}"#, r#"{"name":"","type":""},"#.repeat(9000)); SIZE / 200_000].join(","))),
        ("a huge flag", format!(r#"{HEAD}"incomplete":[{}],"facts":[]}}"#, small_objects(SIZE))),
        ("a huge unknown key", format!(r#"{HEAD}"other":[{}],"facts":[]}}"#, small_objects(SIZE))),
        ("many unknown keys", format!(r#"{HEAD}{}"facts":[]}}"#, (0..SIZE / 12).map(|i| format!(r#""k{i}":0,"#)).collect::<String>())),
    ];
    for (name, file) in &files {
        let before = LIVE.load(SeqCst);
        PEAK.store(before, SeqCst);
        drop(read_export_file_json(file));
        let extra = PEAK.load(SeqCst) - before;
        assert!(extra < 12 * file.len(), "{name}: {} MB for a file of {} MB", extra >> 20, file.len() >> 20);
    }
}
