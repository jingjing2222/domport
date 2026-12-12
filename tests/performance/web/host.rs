//! Enabled only with domport-ffi/web-scene. Node runs the pinned browser and
//! the real Rust ABI in one test process pair. Raw inputs stay in private pipes.
use super::*;
use std::{
    ffi::CString,
    io::{BufRead, BufReader},
    process::{Command, Stdio},
};

#[test]
fn captured_web_assets_pass_through_the_real_tls_origin() {
    let script = Path::new(file!()).with_file_name("transport-check.mjs");
    let script = if script.is_file() {
        script
    } else {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../tests/performance/web/transport-check.mjs")
    }
    .canonicalize()
    .unwrap();
    let mut child = Command::new("node")
        .arg(script)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("Node and pinned fixture dependencies");
    let mut input = child.stdin.take().unwrap();
    let mut observed = 0;
    for line in BufReader::new(child.stdout.take().unwrap()).lines() {
        let command = CString::new(line.unwrap()).unwrap();
        let mut output = vec![0_u8; 262144];
        // SAFETY: the command and output are private disjoint buffers valid for this call.
        let code =
            unsafe { dp_web_scene(command.as_ptr(), output.as_mut_ptr().cast(), output.len()) };
        let end = output.iter().position(|&b| b == 0).unwrap();
        let response: Value = serde_json::from_slice(&output[..end]).unwrap();
        writeln!(input, "{}", json!({"code":code,"value":response})).unwrap();
        observed += 1;
    }
    drop(input);
    assert!(child.wait().unwrap().success());
    assert!(observed >= 32);
    assert!(SESSION.lock().unwrap().is_none());
}
