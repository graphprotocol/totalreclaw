//! Random values in the two Rust crates come from the operating system.

use std::fs;
use std::path::{Path, PathBuf};

fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).unwrap_or_else(|e| panic!("{}: {e}", dir.display())) {
        let path = entry.unwrap().path();
        if path.is_dir() {
            rust_files(&path, out);
        } else if path.extension().is_some_and(|x| x == "rs") {
            out.push(path);
        }
    }
}

/// The source up to the file's test module, without line comments.
fn non_test_code(source: &str) -> String {
    let lines: Vec<&str> = source.lines().collect();
    let end = lines
        .windows(2)
        .position(|w| w[0].trim() == "#[cfg(test)]" && w[1].trim_start().starts_with("mod "))
        .unwrap_or(lines.len());
    lines[..end]
        .iter()
        .filter(|line| !line.trim_start().starts_with("//"))
        .fold(String::new(), |code, line| code + line + "\n")
}

#[test]
fn random_values_come_from_the_operating_system() {
    let core = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut files = Vec::new();
    rust_files(&core.join("src"), &mut files);
    rust_files(&core.join("../totalreclaw-memory/src"), &mut files);
    let found: Vec<String> = files
        .iter()
        .filter(|path| {
            let code = non_test_code(&fs::read_to_string(path).unwrap());
            code.contains("rand::random") || code.contains("thread_rng")
        })
        .map(|path| path.display().to_string())
        .collect();
    assert!(found.is_empty(), "use OsRng in: {found:#?}");
}
