mod test262;
use std::{env, fs, io, process::ExitCode};
fn main() -> ExitCode {
    let input = env::args_os()
        .nth(1)
        .expect("Expected the validated Test262 input archive");
    let sha = env::args()
        .nth(2)
        .expect("Expected the checked-out Git commit");
    assert!(sha.len() == 40 && sha.bytes().all(|ch| ch.is_ascii_hexdigit()));
    let data = fs::read(input).expect("Read standards inputs");
    let suite: test262::Suite = serde_json::from_slice(&data).expect("Parse Test262 inputs");
    if suite
        .execute(&mut io::stdout().lock(), &sha)
        .expect("Write variant records")
    {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}
