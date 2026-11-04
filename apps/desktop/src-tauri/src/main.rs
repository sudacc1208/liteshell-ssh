// Windows 发布构建不显示额外控制台窗口
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if let Err(error) = termarc_desktop_lib::run() {
        eprintln!("LiteShell 启动失败: {error}");
        std::process::exit(1);
    }
}
