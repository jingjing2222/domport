mod cases;
fn main() -> domport_runtime::contract::PortResult<()> {
    for (name, run) in [
        ("admission", cases::admission as fn() -> _),
        ("ordinary", cases::ordinary),
        ("realm", cases::realm),
        ("lifetime", cases::lifetime),
        ("partitions", cases::partitions),
        ("limits", cases::limits),
        ("frames", cases::frames),
        ("dom_limits", cases::dom_limits),
    ] {
        run()?;
        println!("{} {name}", std::env::consts::OS);
    }
    Ok(())
}
