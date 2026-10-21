fn main() {
    if let Err(error) = termarc_desktop_lib::run() {
        eprintln!("TermArc 启动失败: {error}");
        std::process::exit(1);
    }
}
