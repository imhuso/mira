fn main() {
    // `bundle.resources` must exist even for `cargo check`; `bun run build` writes the real file.
    let notices = std::path::Path::new("../dist/THIRD_PARTY_NOTICES.txt");
    if !notices.exists() {
        std::fs::create_dir_all("../dist")
            .and_then(|()| std::fs::write(notices, ""))
            .expect("create the placeholder notices file");
    }
    tauri_build::build()
}
