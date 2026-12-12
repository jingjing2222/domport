use domport_runtime::engine;
use std::{env, path::Path};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = env::args_os().collect();
    if args.len() != 3 {
        return Err("expected an input path and a new report path".into());
    }
    let bytes = std::fs::read(&args[1])?;
    engine::run(&bytes, Path::new(&args[2])).map_err(Into::into)
}
