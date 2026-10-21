fn main() {
    if let Err(error) = termarc_desktop_lib::run() {
        eprintln!("LiteShell 启动失败: {error}");
        std::process::exit(1);
    }
}
