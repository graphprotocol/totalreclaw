//! Random values in the Rust crates come from the operating system.
//!
//! An allow-list over every crate folder under `rust/`: in `src/` (test blocks
//! included) and `build.rs`, the `rand` crate may only be imported with the line
//! in [`ALLOWED_IMPORT`].

use std::fs;
use std::path::{Path, PathBuf};

const ALLOWED_IMPORT: &str = "use rand::{rngs::OsRng, RngCore};";

/// Other uses of the `rand` family: `(file below rust/, trimmed line, reason)`.
const EXCEPTIONS: &[(&str, &str, &str)] = &[];

/// True for a line that names the `rand` family (`rand`, `rand_*`) as a crate,
/// other than the allowed import, or that names `thread_rng`, which another
/// crate can re-export.
fn forbidden(line: &str) -> bool {
    let line = line.trim();
    if line == ALLOWED_IMPORT || line.starts_with("//") {
        return false;
    }
    let ident = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let import = ["use ", "pub use ", "extern crate "]
        .iter()
        .any(|start| line.starts_with(start))
        || (line.starts_with("pub(") && line.contains(" use "));
    let mut rest = line;
    while let Some(start) = rest.find(ident) {
        rest = &rest[start..];
        let end = rest.find(|c| !ident(c)).unwrap_or(rest.len());
        let (name, after) = rest.split_at(end);
        if name == "thread_rng" {
            return true;
        }
        if (name == "rand" || name.starts_with("rand_"))
            && (import || after.trim_start().starts_with("::"))
        {
            return true;
        }
        rest = after;
    }
    false
}

fn files_under(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).unwrap_or_else(|e| panic!("{}: {e}", dir.display())) {
        let path = entry.unwrap().path();
        if path.is_dir() {
            files_under(&path, out);
        } else {
            out.push(path);
        }
    }
}

#[test]
fn only_the_allowed_import_passes() {
    for line in [
        "let n: [u8; 24] = rand::random();",
        "use rand::random;",
        "use rand::{random, RngCore};",
        "use rand::prelude::*;",
        "let mut r = rand::rngs::ThreadRng::default();",
        "rand::thread_rng().fill_bytes(&mut b);",
        "use rand::{rngs::StdRng, SeedableRng};",
        "use rand::rngs::SmallRng;",
        "let mut r = rand::rng();",
        "use rand::{rngs::OsRng as R, RngCore};",
        "use rand as entropy;",
        "use rand;",
        "extern crate rand as entropy;",
        "use {rand::Rng, std::fmt};",
        "use rand_chacha::ChaCha20Rng;",
        "let x = ::rand :: random::<u8>();",
        "pub use rand::{rngs::OsRng, RngCore}; // re-export",
        "use other_crate::thread_rng;",
        "let mut r = thread_rng();",
    ] {
        assert!(forbidden(line), "passed: {line}");
    }
    for line in [
        "    use rand::{rngs::OsRng, RngCore};",
        "OsRng.fill_bytes(&mut nonce);",
        "use chacha20poly1305::aead::OsRng;",
        "let operand = operand::new();",
        "let random = random_id();",
        "// rand::random is not used here",
        "// thread_rng is not used here",
        "let thread_rng_count = 0;",
    ] {
        assert!(!forbidden(line), "refused: {line}");
    }
}

#[test]
fn random_values_come_from_the_operating_system() {
    let rust = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let mut found = Vec::new();
    let mut crates = 0;
    for entry in fs::read_dir(rust).unwrap() {
        let dir = entry.unwrap().path();
        if !dir.join("Cargo.toml").is_file() {
            continue;
        }
        crates += 1;
        // A renamed dependency would hide the crate's name from the check below.
        let manifest = fs::read_to_string(dir.join("Cargo.toml")).unwrap();
        if manifest.replace(' ', "").contains("package=\"rand") {
            found.push(format!("{}: renames a rand crate", dir.display()));
        }
        let mut files = Vec::new();
        files_under(&dir.join("src"), &mut files);
        if dir.join("build.rs").is_file() {
            files.push(dir.join("build.rs"));
        }
        for path in files.iter().filter(|p| p.extension().is_some_and(|x| x == "rs")) {
            let name = path.strip_prefix(rust).unwrap().to_string_lossy().replace('\\', "/");
            for (number, line) in fs::read_to_string(path).unwrap().lines().enumerate() {
                let excepted = EXCEPTIONS
                    .iter()
                    .any(|(file, text, _)| *file == name && *text == line.trim());
                if forbidden(line) && !excepted {
                    found.push(format!("{name}:{}: {}", number + 1, line.trim()));
                }
            }
        }
    }
    assert!(crates >= 2, "crate folders not found under {}", rust.display());
    assert!(
        found.is_empty(),
        "take random values from OsRng (`{ALLOWED_IMPORT}`), or add an exception with a reason: {found:#?}"
    );
}
