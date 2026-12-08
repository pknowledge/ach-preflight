use std::fs;
use std::path::{Component, Path, PathBuf};

const ALLOWED_EXTENSIONS: &[&str] = &[
    "ach", "txt", "dat", "nacha", "csv", "html", "xml", "json", "achproj", "achvault",
];
const MAX_FILE_BYTES: u64 = 200 * 1024 * 1024;

fn validate_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("File path cannot be empty.".into());
    }
    if trimmed.contains('\0') {
        return Err("Invalid null byte in file path.".into());
    }
    // Block Windows Alternate Data Streams (e.g. file.txt:stream)
    if trimmed.get(2..).map_or(false, |rest| rest.contains(':')) {
        return Err("Alternate data streams are not allowed.".into());
    }
    let path = Path::new(trimmed);
    for comp in path.components() {
        if matches!(comp, Component::ParentDir) {
            return Err("Parent directory traversal ('..') is not allowed.".into());
        }
    }
    if let Ok(sym) = fs::symlink_metadata(path) {
        if sym.file_type().is_symlink() {
            return Err("Symbolic links are not allowed.".into());
        }
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .ok_or_else(|| "File must have an allowed extension.".to_string())?;
    if !ALLOWED_EXTENSIONS.contains(&ext.as_str()) {
        return Err(format!("Unsupported file extension '.{ext}'."));
    }
    Ok(path.to_path_buf())
}

#[tauri::command]
fn save_text_file(path: String, contents: String) -> Result<(), String> {
    let target = validate_path(&path)?;
    let file_name = target
        .file_name()
        .ok_or_else(|| "Invalid file name.".to_string())?
        .to_owned();
    let parent = match target.parent() {
        Some(p) if !p.as_os_str().is_empty() => {
            fs::create_dir_all(p).map_err(|e| e.to_string())?;
            fs::canonicalize(p).map_err(|e| e.to_string())?
        }
        _ => std::env::current_dir().map_err(|e| e.to_string())?,
    };
    fs::write(parent.join(file_name), contents).map_err(|e| e.to_string())
}

#[tauri::command]
fn read_text_file(path: String) -> Result<String, String> {
    let target = validate_path(&path)?;
    let canonical = fs::canonicalize(&target).map_err(|e| e.to_string())?;
    let meta = fs::metadata(&canonical).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("Target path is not a regular file.".into());
    }
    if meta.len() > MAX_FILE_BYTES {
        return Err("File exceeds maximum allowed size (200 MB).".into());
    }
    fs::read_to_string(canonical).map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![save_text_file, read_text_file])
        .run(tauri::generate_context!())
        .expect("error while running ACH Preflight");
}
