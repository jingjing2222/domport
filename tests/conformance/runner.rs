mod test262;
use std::{env, fs, io, process::ExitCode};
fn main() -> ExitCode {
    let input = env::args_os()
        .nth(1)
        .expect("Expected the validated Test262 input archive");
    let data = fs::read(input).expect("Read standards inputs");
    let suite: test262::Suite = serde_json::from_slice(&data).expect("Parse Test262 inputs");
    if suite
        .execute(&mut io::stdout().lock())
        .expect("Write variant records")
    {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}
