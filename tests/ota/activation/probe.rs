mod entry;
mod scenario;
fn main() {
    let mut args = std::env::args().skip(1);
    let dir = std::path::PathBuf::from(args.next().unwrap());
    match args.next().as_deref() {
        Some("loader") => entry::exercise(&dir.join("loader")),
        Some("normal") => scenario::normal(&dir),
        Some("launch") => scenario::crash(&dir),
        Some("confirmed") => scenario::interrupt_recovery(&dir),
        Some("restart") => scenario::restore(&dir),
        _ => panic!("unknown scenario"),
    }
}
