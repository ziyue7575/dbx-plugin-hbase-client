// 实现计划
// 1. 定位 DBX 自带的 JRE 21。
// 2. 将宿主的协议管道直接交给 Java 后端。
use std::{env, io, path::{Path, PathBuf}, process::{Command, ExitCode, Stdio}};

fn find_java(executable: &Path) -> io::Result<PathBuf> {
    if let Some(home) = env::var_os("HBASE_JAVA_HOME") {
        let java = PathBuf::from(home).join("bin").join("java.exe");
        if java.is_file() {
            return Ok(java);
        }
        return Err(io::Error::new(io::ErrorKind::NotFound, "HBASE_JAVA_HOME does not contain bin/java.exe"));
    }
    let data = env::var_os("DBX_PLUGIN_DATA_DIR").map(PathBuf::from);
    for root in data.as_deref().into_iter().chain(std::iter::once(executable)) {
        for ancestor in root.ancestors() {
            for relative in ["agents/jre-21/bin/java.exe", "data/agents/jre-21/bin/java.exe"] {
                let java = ancestor.join(relative);
                if java.is_file() {
                    return Ok(java);
                }
            }
        }
    }
    Err(io::Error::new(io::ErrorKind::NotFound, "DBX JRE 21 was not found; set HBASE_JAVA_HOME"))
}

fn run() -> io::Result<ExitCode> {
    let executable = env::current_exe()?;
    let directory = executable.ancestors().nth(3)
        .ok_or_else(|| io::Error::other("Invalid sidecar path"))?.join("lib");
    let classpath = env::join_paths([directory.join("hbase-rpc.jar"), directory.join("hbase-client.jar")])
        .map_err(io::Error::other)?;
    let status = Command::new(find_java(&executable)?)
        .args(["-Xmx256m", "-Djava.awt.headless=true", "-cp"])
        .arg(classpath)
        .arg("local.hbase.Sidecar")
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status()?;
    Ok(ExitCode::from(if status.success() { 0 } else { 1 }))
}

fn main() -> ExitCode {
    run().unwrap_or_else(|error| {
        eprintln!("HBase sidecar: {error}");
        ExitCode::FAILURE
    })
}
