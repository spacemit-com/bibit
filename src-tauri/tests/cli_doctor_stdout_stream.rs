//! BIT-CLI-04 的 crate 外回归：诊断报告按**真实输出流**判定终端能力。
//!
//! `src/runtime/cli_style.rs` 里的用例全部手工构造 `TtyProfile`，绕开了
//! `TtyProfile::detect_on` / `OutputStream::probe`。于是把 `cli.rs` 的
//! `detect_on(OutputStream::Stdout)` 退回按 stderr 判定的 `detect()` 时，所有测试
//! 仍然全绿，而 `bibit --doctor | cat` 会在管道里漏出 ANSI 序列。
//!
//! 这里用伪终端造出真实的终端/管道组合，把「stdout 进管道不上色」和
//! 「真 15 列终端退化成无框列表」两条验收钉在真实二进制上。

use std::fs::File;
use std::io::Read;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::process::{Command, Stdio};

const BIBIT_BIN: &str = env!("CARGO_BIN_EXE_bibit-gui");

/// 开一对伪终端，返回 (master, slave)。slave 接到子进程的某个流上就成了真终端。
fn open_pty() -> Option<(OwnedFd, OwnedFd)> {
    let mut master: libc::c_int = -1;
    let mut slave: libc::c_int = -1;
    // SAFETY: openpty 只写我们传入的三个出参；termp/winp 传空指针表示用默认值。
    let result = unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
        )
    };
    if result != 0 || master < 0 || slave < 0 {
        return None;
    }
    // SAFETY: 两个 fd 由 openpty 新建并归本进程所有，交回 OwnedFd 负责关闭。
    unsafe {
        Some((
            OwnedFd::from_raw_fd(master),
            OwnedFd::from_raw_fd(slave),
        ))
    }
}

/// 把一个 tty 的窗口尺寸设成给定列宽（内核据此回答 `TIOCGWINSZ`）。
fn set_columns(fd: libc::c_int, columns: u16) {
    let size = libc::winsize {
        ws_row: 40,
        ws_col: columns,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // SAFETY: TIOCSWINSZ 只把尺寸写进内核；fd 是本进程持有的 master。
    unsafe {
        libc::ioctl(fd, libc::TIOCSWINSZ, &size);
    }
}

fn doctor_command(data_root: &std::path::Path) -> Command {
    let mut command = Command::new(BIBIT_BIN);
    command
        .arg("--cli")
        .arg("--doctor")
        .env_remove("NO_COLOR")
        .env("TERM", "xterm-256color")
        .env("COLORTERM", "truecolor")
        .env("JAN_DATA_FOLDER", data_root)
        // 必然连不上的地址：诊断本身仍写 stdout 并正常返回。
        .env("BIBIT_BIANBU_RUNTIME_URL", "http://127.0.0.1:1");
    command
}

#[test]
fn a_piped_stdout_stays_free_of_ansi_even_though_stderr_is_a_terminal() {
    let Some((_master, slave)) = open_pty() else {
        eprintln!("跳过：本环境无法创建伪终端（无 /dev/ptmx）");
        return;
    };
    let data_root = tempfile::tempdir().unwrap();

    let mut child = doctor_command(data_root.path())
        // stdout 是管道：能力判定必须落到「非终端」，即便 stderr 是真终端。
        .stdout(Stdio::piped())
        .stderr(Stdio::from(slave))
        .spawn()
        .expect("bibit 二进制应能启动");

    let mut stdout = Vec::new();
    child
        .stdout
        .take()
        .expect("stdout 应被接管")
        .read_to_end(&mut stdout)
        .unwrap();
    let status = child.wait().unwrap();
    let text = String::from_utf8_lossy(&stdout);

    assert!(text.contains("环境诊断"), "stdout 应是诊断报告：{text}");
    assert!(
        !stdout.contains(&0x1b),
        "stdout 进管道时不得出现 ANSI 序列（stderr 的终端能力不能被借来装饰 stdout）：{text:?}"
    );
    assert_eq!(
        status.code(),
        Some(1),
        "Runtime 连不上时退出码应为 1（环境不健康）"
    );
}

#[test]
fn a_real_very_narrow_terminal_drops_the_frame_instead_of_overflowing() {
    let Some((master, slave)) = open_pty() else {
        eprintln!("跳过：本环境无法创建伪终端（无 /dev/ptmx）");
        return;
    };
    // 15 列：低于画框所需的 24 列内容宽度，必须退化。
    set_columns(master.as_raw_fd(), 15);
    let data_root = tempfile::tempdir().unwrap();

    let mut child = doctor_command(data_root.path())
        .stdout(Stdio::from(slave))
        .stderr(Stdio::null())
        .spawn()
        .expect("bibit 二进制应能启动");

    let mut reader = File::from(master);
    let mut raw = Vec::new();
    // 子进程退出、slave 关闭后，master 读会以 EIO 结束；那正是正常的收尾。
    let _ = reader.read_to_end(&mut raw);
    let _ = child.wait();
    let text = String::from_utf8_lossy(&raw);

    assert!(text.contains("环境诊断"), "窄终端下报告仍要可读：{text:?}");
    // 只断言框线字符：`│` 也用在目录树的 trunk 上，拿它当锚点会在树非空时假失败。
    assert!(
        !text.contains('╭') && !text.contains('╰'),
        "15 列终端不能画边框（会把内容挤成一列一个字）：{text:?}"
    );
}

#[test]
fn a_truncated_workspace_reports_a_warning_without_touching_user_files() {
    let data_root = tempfile::tempdir().unwrap();
    let workspace = data_root.path().join("runtime/hermes");
    std::fs::create_dir_all(&workspace).unwrap();
    let probe = workspace.join(".bibit-doctor-write-probe");
    std::fs::write(&probe, b"keep user data").unwrap();
    for index in 0..33 {
        std::fs::write(workspace.join(format!("visible-{index:02}.txt")), b"x").unwrap();
    }

    let output = doctor_command(data_root.path())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .expect("bibit 二进制应能启动");
    let text = String::from_utf8_lossy(&output.stdout);

    assert_eq!(output.status.code(), Some(1));
    assert!(
        text.contains("需要注意：目录树已截断，未展示全部文件"),
        "目录超过预算时应给出可读警告：{text}"
    );
    assert!(!output.stdout.contains(&0x1b), "管道输出不得包含 ANSI：{text:?}");
    assert_eq!(std::fs::read(&probe).unwrap(), b"keep user data");
    assert_eq!(std::fs::read_dir(&workspace).unwrap().count(), 34);
}
